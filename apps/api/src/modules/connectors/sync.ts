import { and, eq, sql } from 'drizzle-orm'
import {
  extractJsonRecords,
  extractRecordsFromPayload,
  externalKeyFromMapped,
  getValueAtPath,
  normalizeConnectorParseConfig,
  type ConnectorParseConfig,
} from '@datavalley/shared'
import type { Env } from '../../config/env.js'
import type { AppDatabase } from '../../database/client.js'
import {
  connectorRowLinks,
  connectorSyncJobs,
  dataConnectors,
  tableCells,
  tableConnectorBindings,
  tableRows,
  tables,
} from '../../database/schema.js'
import { parseCell } from '../../column-types/index.js'
import { badRequest, notFound } from '../../errors.js'
import { writeAudit } from '../../security/audit.js'
import type { Subject } from '../../security/subject.js'
import { loadColumns, type LoadedColumn } from '../tables/service.js'
import { publishTableSignal } from '../realtime/publish.js'
import { assertTableDataEditable } from '../tables/resolve.js'
import { notifySyncFailure } from '../rows/notices.js'
import { rowDeleteRestriction } from '../rows/delete-guard.js'
import { persistCell } from '../rows/cells.js'
import { invalidateFormulaCacheForTable } from '../formulas/formula-cache.js'
import { mutateRowCells } from '../rows/mutate.js'
import { settleRowWrites } from '../rows/service.js'
import { fetchConnectorPayload, type ConnectorAuthConfig } from './fetch.js'
import { connectorApiKey } from './service.js'
import { generateKeyBetween } from 'fractional-indexing'

type ConnectorPayloadFetch = typeof fetchConnectorPayload

let payloadFetch: ConnectorPayloadFetch = fetchConnectorPayload

/** Tests substitute the outbound request so sync can run without a public host. */
export function setConnectorSyncFetchForTests(fetchPayload: ConnectorPayloadFetch | null) {
  payloadFetch = fetchPayload ?? fetchConnectorPayload
}

export async function executeConnectorSyncJob(
  db: AppDatabase,
  env: Env,
  input: { connectorId: string; tableId?: string; actorUserId?: string; syncJobId?: string },
) {
  try {
    return await runConnectorSync(db, env, input)
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Sync failed'
    if (input.syncJobId) {
      await db
        .update(connectorSyncJobs)
        .set({ status: 'failed', error: message, finishedAt: new Date() })
        .where(eq(connectorSyncJobs.id, input.syncJobId))
    }
    try {
      await notifySyncFailure(db, env, {
        connectorId: input.connectorId,
        tableId: input.tableId,
        actorUserId: input.actorUserId,
        message,
      })
    } catch {
      // Keep the original sync error if the notice cannot be stored.
    }
    throw error
  }
}

const SYNC_CHUNK_SIZE = 500

function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body)
  } catch {
    throw badRequest('The connector response is not valid JSON')
  }
}

async function runConnectorSync(
  db: AppDatabase,
  env: Env,
  input: { connectorId: string; tableId?: string; actorUserId?: string; syncJobId?: string },
) {
  const connector = await loadConnector(db, input.connectorId)
  if (!connector.enabled) throw badRequest('Connector is disabled')
  const parse = normalizeConnectorParseConfig(connector.parse)
  validateRetention(parse, connector.retention as { mode: string; missingAfterDays?: number })
  const bindings = await listBindings(db, input.connectorId, input.tableId)
  if (bindings.length === 0) {
    throw badRequest(
      'Connector has no linked tables. Create a table via “From connector” or link an existing table.',
    )
  }
  const auth = connector.auth as ConnectorAuthConfig
  const apiKey = connectorApiKey(env, connector)
  const body = await payloadFetch(connector.source as never, auth, apiKey)
  const format = connector.format as 'json' | 'csv' | 'xml' | 'html'
  const jsonRoot = format === 'json' ? parseJsonBody(body) : undefined
  const mappedRows = extractRecordsFromPayload(format, body, parse)
  const jsonRecords = format === 'json' ? extractJsonRecords(jsonRoot, parse) : []
  const stats = { imported: 0, updated: 0, deleted: 0, bindings: bindings.length }
  const actor = input.actorUserId
    ? ({ id: input.actorUserId, kind: 'user', role: 'admin', source: 'web', user: null } as Subject)
    : null
  const actorId = input.actorUserId || connector.createdBy || 'system'
  for (const binding of bindings) {
    const result = await syncBinding(
      db,
      connector.id,
      binding,
      mappedRows,
      jsonRecords,
      parse,
      format,
      actor,
    )
    stats.imported += result.imported
    stats.updated += result.updated
    stats.deleted += result.deleted
    await publishTableSignal(db, actorId, binding.tableId, 'rows.changed')
    await publishTableSignal(db, actorId, binding.tableId, 'tables.changed')
  }
  if (input.syncJobId) {
    await db
      .update(connectorSyncJobs)
      .set({ status: 'completed', stats, finishedAt: new Date() })
      .where(eq(connectorSyncJobs.id, input.syncJobId))
  }
  if (actor) {
    await writeAudit(db, actor, {
      action: 'connector.sync',
      resourceType: 'connector',
      resourceId: connector.id,
      metadata: stats,
    })
  }
  return stats
}

async function syncBinding(
  db: AppDatabase,
  connectorId: string,
  binding: typeof tableConnectorBindings.$inferSelect,
  mappedRows: Record<string, string>[],
  jsonRecords: unknown[],
  parse: ConnectorParseConfig,
  format: string,
  actor: Subject | null,
) {
  const [table] = await db.select().from(tables).where(eq(tables.id, binding.tableId)).limit(1)
  if (!table) throw notFound()
  assertTableDataEditable(table)
  const columns = await loadColumns(db, table.id)
  const columnMap = binding.columnMap as Record<string, string>
  const syncMode = binding.syncMode === 'append_only' ? 'append_only' : 'upsert'
  const seenKeys = new Set<string>()
  let imported = 0
  let updated = 0
  const touched: { columnId: string; rowId: string }[] = []
  const [last] = await db
    .select({ position: tableRows.position })
    .from(tableRows)
    .where(eq(tableRows.tableId, table.id))
    .orderBy(sql`${tableRows.position} COLLATE "C" DESC`)
    .limit(1)
  let rowPos: string | null = last?.position ?? null
  // Commit in chunks so a large payload does not hold row locks for the whole sync. Upserts make a re-run safe after a failed chunk.
  for (let start = 0; start < mappedRows.length; start += SYNC_CHUNK_SIZE) {
    await db.transaction(async (tx) => {
      for (
        let index = start;
        index < Math.min(start + SYNC_CHUNK_SIZE, mappedRows.length);
        index += 1
      ) {
        const mapped = mappedRows[index]
        const rawRecord = format === 'json' ? jsonRecords[index] : mapped
        const externalKey =
          (format === 'json' && parse.externalIdPath
            ? String(getValueAtPath(rawRecord, parse.externalIdPath) ?? '')
            : externalKeyFromMapped(mapped, parse)) || null
        if (externalKey) seenKeys.add(externalKey)
        if (syncMode === 'upsert' && externalKey) {
          const [link] = await tx
            .select()
            .from(connectorRowLinks)
            .where(
              and(
                eq(connectorRowLinks.tableId, table.id),
                eq(connectorRowLinks.externalKey, externalKey),
              ),
            )
            .limit(1)
          if (link) {
            touched.push(
              ...(await writeMappedCells(
                tx,
                table.id,
                link.rowId,
                columns,
                columnMap,
                mapped,
              )),
            )
            await tx
              .update(connectorRowLinks)
              .set({ lastSeenAt: new Date() })
              .where(eq(connectorRowLinks.id, link.id))
            updated += 1
            continue
          }
        }
        rowPos = generateKeyBetween(rowPos, null)
        const [numbered] = await tx
          .update(tables)
          .set({ nextRowNumber: sql`${tables.nextRowNumber} + 1` })
          .where(eq(tables.id, table.id))
          .returning({ nextRowNumber: tables.nextRowNumber })
        const [row] = await tx
          .insert(tableRows)
          .values({
            tableId: table.id,
            position: rowPos,
            rowNumber: numbered.nextRowNumber - 1,
            createdBy: actor?.id ?? null,
          })
          .returning()
        touched.push(
          ...(await writeMappedCells(
            tx,
            table.id,
            row.id,
            columns,
            columnMap,
            mapped,
          )),
        )
        if (externalKey && syncMode === 'upsert') {
          await tx
            .insert(connectorRowLinks)
            .values({ tableId: table.id, externalKey, rowId: row.id, lastSeenAt: new Date() })
        }
        imported += 1
      }
    })
  }
  const retention = await loadConnector(db, connectorId)
  const policy = retention.retention as { mode: string; missingAfterDays?: number }
  let deleted = 0
  if (policy.mode === 'drop_missing' && parse.externalIdPath) {
    deleted = await applyRetention(db, table.id, seenKeys, policy.missingAfterDays ?? 7, actor)
  }
  await db
    .update(tableConnectorBindings)
    .set({
      lastSyncAt: new Date(),
      lastSyncStatus: 'completed',
      lastError: null,
      updatedAt: new Date(),
    })
    .where(eq(tableConnectorBindings.id, binding.id))
  if (actor) {
    await settleRowWrites(db, {
      subject: actor,
      touches: touched.map((cell) => ({ tableId: table.id, columnId: cell.columnId, rowId: cell.rowId })),
      wholeTableIds: [table.id],
    })
  } else if (touched.length > 0 || deleted > 0) {
    await invalidateFormulaCacheForTable(db, table.id)
  }
  return { imported, updated, deleted }
}

async function writeMappedCells(
  db: AppDatabase,
  tableId: string,
  rowId: string,
  columns: LoadedColumn[],
  columnMap: Record<string, string>,
  mapped: Record<string, string>,
) {
  const planned: { columnId: string; column: LoadedColumn; raw: string }[] = []
  for (const [fieldKey, columnId] of Object.entries(columnMap)) {
    const column = columns.find((item) => item.id === columnId)
    if (!column || column.type === 'formula' || column.type === 'row_id') continue
    planned.push({ columnId, column, raw: mapped[fieldKey] ?? '' })
  }
  if (planned.length === 0) return []
  const mutated = await mutateRowCells(db, {
    rowId,
    expected: null,
    keys: planned.map((cell) => cell.columnId),
    apply: async (tx) => {
      for (const cell of planned) {
        const parsed = parseCell(cell.column, cell.raw)
        if (!parsed) {
          await tx
            .delete(tableCells)
            .where(and(eq(tableCells.rowId, rowId), eq(tableCells.columnId, cell.columnId)))
          continue
        }
        await persistCell(tx, {
          tableId,
          rowId,
          columnId: cell.columnId,
          parsed,
          background: null,
          formatRules: [],
          mode: 'replace',
        })
      }
    },
  })
  if (mutated.status !== 'saved') throw new Error('Could not record the synced row version')
  return planned.map((cell) => ({ columnId: cell.columnId, rowId }))
}

async function applyRetention(
  db: AppDatabase,
  tableId: string,
  seenKeys: Set<string>,
  missingAfterDays: number,
  actor: Subject | null,
) {
  const cutoff = new Date(Date.now() - missingAfterDays * 86_400_000)
  const links = await db
    .select()
    .from(connectorRowLinks)
    .where(eq(connectorRowLinks.tableId, tableId))
  const doomed = links.filter((link) => !seenKeys.has(link.externalKey) && link.lastSeenAt < cutoff)
  let deleted = 0
  for (const link of doomed) {
    const [row] = await db.select({ id: tableRows.id }).from(tableRows).where(eq(tableRows.id, link.rowId)).limit(1)
    if (!row) {
      await db.delete(connectorRowLinks).where(eq(connectorRowLinks.id, link.id))
      continue
    }
    const restriction = await rowDeleteRestriction(db, link.rowId)
    if (restriction.restricted) continue
    await db.delete(tableRows).where(eq(tableRows.id, link.rowId))
    if (actor) {
      await writeAudit(db, actor, {
        action: 'row.delete',
        resourceType: 'row',
        resourceId: link.rowId,
        metadata: { connector: true },
      })
    }
    deleted += 1
  }
  return deleted
}

function validateRetention(
  parse: ConnectorParseConfig,
  retention: { mode: string; missingAfterDays?: number },
) {
  if (retention.mode === 'drop_missing' && !parse.externalIdPath) {
    throw badRequest('Retention requires an external id field in the connector mapping')
  }
}

async function listBindings(db: AppDatabase, connectorId: string, tableId?: string) {
  if (tableId) {
    return db
      .select()
      .from(tableConnectorBindings)
      .where(
        and(
          eq(tableConnectorBindings.connectorId, connectorId),
          eq(tableConnectorBindings.tableId, tableId),
        ),
      )
  }
  return db
    .select()
    .from(tableConnectorBindings)
    .where(eq(tableConnectorBindings.connectorId, connectorId))
}

async function loadConnector(db: AppDatabase, id: string) {
  const [row] = await db.select().from(dataConnectors).where(eq(dataConnectors.id, id)).limit(1)
  if (!row) throw notFound()
  return row
}
