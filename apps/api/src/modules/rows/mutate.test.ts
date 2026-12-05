import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { permissionGrants, tableCells, tableConnectorBindings, tableRows } from '../../database/schema.js'
import { executeConnectorSyncJob, setConnectorSyncFetchForTests } from '../connectors/sync.js'
import { ApiSession, createHarness, createUser, login, userByName, type Harness } from '../../test/harness.js'
import { mutateRowCells } from './mutate.js'

const password = 'correct horse battery'

describe('row mutation', () => {
  let harness: Harness
  let session: ApiSession

  beforeAll(async () => {
    harness = await createHarness()
    await createUser(harness.db, harness.env, harness.organizationId, {
      username: 'ada',
      email: 'ada@example.com',
      password,
      role: 'admin',
    })
    await createUser(harness.db, harness.env, harness.organizationId, {
      username: 'bea',
      email: 'bea@example.com',
      password,
    })
    session = await new ApiSession(harness.app).prepare()
    expect((await login(session, 'ada', password)).statusCode).toBe(200)
  })

  afterAll(async () => {
    setConnectorSyncFetchForTests(null)
    await harness?.close()
  })

  it('merges a stale edit of a different cell and rejects a stale edit of the same cell', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Merge' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Rows' } })).json().table.id as string
    const nameId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Name', type: 'text' } })).json().column.id as string
    const cityId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'City', type: 'text' } })).json().column.id as string
    const created = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/rows`, payload: { cells: { [nameId]: 'Ada' } } })).json().row
    const base = created.version as number

    const renamed = await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${created.id}`,
      payload: { version: base, cells: { [nameId]: 'Ada L.' } },
    })
    expect(renamed.statusCode).toBe(200)
    const moved = await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${created.id}`,
      payload: { version: base, cells: { [cityId]: 'London' } },
    })
    expect(moved.statusCode).toBe(200)
    expect(moved.json().row.cells).toMatchObject({ [nameId]: 'Ada L.', [cityId]: 'London' })

    const stale = await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${created.id}`,
      payload: { version: base, cells: { [nameId]: 'Overwrite' } },
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.details.row.cells[nameId]).toBe('Ada L.')
  })

  it('rolls the version back when a cell write is interrupted, so the stored formula still matches the cells', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Interrupt' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Lines' } })).json().table.id as string
    const amountId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Amount', type: 'number' } })).json().column.id as string
    const totalId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Total', type: 'formula' } })).json().column.id as string
    const created = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/rows`, payload: { cells: { [amountId]: 3 } } })).json().row
    expect((await session.inject({ method: 'POST', url: `/api/v1/columns/${totalId}/formula`, payload: { expression: '[Amount] * 2' } })).statusCode).toBe(200)

    const before = await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })
    const beforeRow = (before.json().rows as { id: string; version: number; cells: Record<string, unknown> }[]).find((row) => row.id === created.id)
    expect(beforeRow?.cells[totalId]).toBe(6)
    const version = beforeRow?.version ?? created.version

    await expect(
      mutateRowCells(harness.db, {
        rowId: created.id,
        expected: version,
        keys: [amountId],
        apply: async (tx) => {
          await tx
            .update(tableCells)
            .set({ valueNumber: '9.0000' })
            .where(and(eq(tableCells.rowId, created.id), eq(tableCells.columnId, amountId)))
          throw new Error('interrupted')
        },
      }),
    ).rejects.toThrow('interrupted')

    const [stored] = await harness.db.select().from(tableRows).where(eq(tableRows.id, created.id))
    expect(stored.version).toBe(version)
    const [cell] = await harness.db
      .select()
      .from(tableCells)
      .where(and(eq(tableCells.rowId, created.id), eq(tableCells.columnId, amountId)))
    expect(cell.valueNumber).toBe('3.0000')
    const after = await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })
    const afterRow = (after.json().rows as { id: string; cells: Record<string, unknown> }[]).find((row) => row.id === created.id)
    expect(afterRow?.cells[amountId]).toBe(3)
    expect(afterRow?.cells[totalId]).toBe(6)
  })

  it('lets an automation write a denied column and keeps the formula on the new cells', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Flow' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Deals' } })).json().table.id as string
    const amountId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Amount', type: 'number' } })).json().column.id as string
    const noteId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Note', type: 'text' } })).json().column.id as string
    const cityId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'City', type: 'text' } })).json().column.id as string
    const totalId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Total', type: 'formula' } })).json().column.id as string
    const created = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/rows`, payload: { cells: { [amountId]: 1 } } })).json().row
    expect((await session.inject({ method: 'POST', url: `/api/v1/columns/${totalId}/formula`, payload: { expression: '[Amount] * 2' } })).statusCode).toBe(200)
    expect(
      (
        await session.inject({
          method: 'POST',
          url: `/api/v1/projects/${projectId}/members`,
          payload: { username: 'bea', preset: 'sales' },
        })
      ).statusCode,
    ).toBe(200)
    const bea = await userByName(harness.db, 'bea')
    await harness.db.insert(permissionGrants).values({
      subjectType: 'user',
      subjectId: bea.id,
      resourceType: 'column',
      resourceId: noteId,
      action: 'edit',
      effect: 'deny',
    })
    const flow = {
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1',
      name: 'Fill note',
      enabled: true,
      nodes: [
        { id: 'start', type: 'trigger', tableId, event: 'column_changed', columnId: amountId, position: { x: 0, y: 0 } },
        {
          id: 'fill',
          type: 'action',
          action: 'update_source',
          tableId,
          linkColumnId: null,
          fields: [
            { columnId: noteId, value: { kind: 'literal', value: 'from flow' } },
            { columnId: cityId, value: { kind: 'literal', value: 'London' } },
          ],
          position: { x: 0, y: 160 },
        },
      ],
      edges: [{ id: 'to-fill', source: 'start', target: 'fill', when: null }],
    }
    expect(
      (
        await session.inject({
          method: 'PUT',
          url: `/api/v1/projects/${projectId}/automations`,
          payload: { rules: [], flows: [flow] },
        })
      ).statusCode,
    ).toBe(200)

    const sales = await new ApiSession(harness.app).prepare()
    expect((await login(sales, 'bea', password)).statusCode).toBe(200)
    const patched = await sales.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${created.id}`,
      payload: { version: created.version, cells: { [amountId]: 5 } },
    })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().row.cells[noteId]).toBe('from flow')
    expect(patched.json().row.cells[cityId]).toBe('London')
    expect(patched.json().row.cells[totalId]).toBe(10)

    const denied = await sales.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${patched.json().row.id}`,
      payload: { version: patched.json().row.version, cells: { [noteId]: 'edited' } },
    })
    expect(denied.statusCode).toBe(404)

    const [stored] = await harness.db.select().from(tableRows).where(eq(tableRows.id, created.id))
    expect(stored.cellVersions[noteId]).toBe(stored.version)
    expect(stored.cellVersions[cityId]).toBe(stored.version)
    expect(stored.cellVersions[noteId]).toBe(stored.cellVersions[cityId])
  })

  it('stores a connector row version with the synced cells and the formula that reads them', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Sync' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Feed' } })).json().table.id as string
    const amountId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Amount', type: 'number' } })).json().column.id as string
    const titleId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Title', type: 'text' } })).json().column.id as string
    const totalId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Total', type: 'formula' } })).json().column.id as string
    const connector = await session.inject({
      method: 'POST',
      url: '/api/v1/connectors',
      payload: {
        name: 'Feed',
        source: { baseUrl: 'https://example.com/data.json' },
        format: 'json',
        parse: {
          version: 1,
          recordsPath: 'items',
          externalIdPath: 'id',
          fields: [
            { sourceKey: 'name', targetFieldKey: 'name', targetLabel: 'Title' },
            { sourceKey: 'amount', targetFieldKey: 'amount', targetLabel: 'Amount' },
          ],
        },
      },
    })
    const connectorId = connector.json().connector.id as string
    await harness.db.insert(tableConnectorBindings).values({
      tableId,
      connectorId,
      columnMap: { name: titleId, amount: amountId },
      syncMode: 'upsert',
    })
    const ada = await userByName(harness.db, 'ada')
    try {
      setConnectorSyncFetchForTests(async () => JSON.stringify({ items: [{ id: 'ext-1', name: 'Ada', amount: '4' }] }))
      const imported = await executeConnectorSyncJob(harness.db, harness.env, {
        connectorId,
        tableId,
        actorUserId: ada.id,
      })
      expect(imported.imported).toBe(1)
      expect((await session.inject({ method: 'POST', url: `/api/v1/columns/${totalId}/formula`, payload: { expression: '[Amount] * 2' } })).statusCode).toBe(200)

      const [stored] = await harness.db.select().from(tableRows).where(eq(tableRows.tableId, tableId))
      expect(stored.version).toBe(2)
      expect(stored.cellVersions[amountId]).toBe(stored.version)
      expect(stored.cellVersions[titleId]).toBe(stored.version)
      const listed = await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })
      const row = listed.json().rows[0] as { cells: Record<string, unknown> }
      expect(row.cells[amountId]).toBe(4)
      expect(row.cells[titleId]).toBe('Ada')
      expect(row.cells[totalId]).toBe(8)
    } finally {
      setConnectorSyncFetchForTests(null)
    }
  })
})
