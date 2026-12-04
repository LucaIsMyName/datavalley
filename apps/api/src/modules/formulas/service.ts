import { and, asc, count, eq, inArray, isNull, max, or, sql, sum, type SQL } from 'drizzle-orm'
import {
  bracketRowAsks,
  canonicalize,
  collectRefs,
  conditionBlock,
  displayFormula,
  LIMITS,
  ownRowFormula,
  parseFormula,
  resolveBrackets,
  isFormulaError,
  matchesCriterion,
  runFormula,
  wholeColumnInMath,
  type AstNode,
  type BracketCatalog,
  type FormulaValue,
  type RefNode,
} from '@datavalley/formula-engine'
import type { AppDatabase } from '../../database/client.js'
import {
  columnOptions,
  formulaCache,
  formulaDependencies,
  formulas,
  relationRecords,
  tableCells,
  tableColumns,
  tableRows,
  tableStatuses,
  tableTags,
  tables,
  users,
} from '../../database/schema.js'
import { isDateRangeValue, selectColumnMultiple, swatchName, type FormatRule, type Grant } from '@datavalley/shared'
import { readCell } from '../../column-types/index.js'
import { badRequest } from '../../errors.js'
import { deleteFormulaCacheById } from './formula-cache.js'
import { publishTableSignal } from '../realtime/publish.js'
import { allows, resolveGrants } from '../../security/access.js'
import { sha256 } from '../../security/crypto.js'
import type { Subject } from '../../security/subject.js'
import { loadColumns, requireTable, type LoadedColumn } from '../tables/service.js'
import { rowViewDenied } from '../rows/query.js'
import { bracketCatalog, loadProjectCatalogColumns } from './catalog.js'

export { formulaCatalog } from './catalog.js'

const textTypes = new Set(['text', 'long_text', 'mail', 'url', 'date', 'datetime'])

function bindCellNames(expression: string, names: Record<string, RefNode>) {
  const bound = { ...names }
  const pattern = /([A-Za-z_][A-Za-z0-9_.]*)@([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/g
  for (const match of expression.matchAll(pattern)) {
    const base = names[match[1]]
    if (base) bound[match[0]] = { ...base, rowId: match[2] }
  }
  return bound
}

async function namesFor(db: AppDatabase, subject: Subject, tableId: string, expression = '') {
  const table = await requireTable(db, subject, tableId, 'view')
  const grants = await resolveGrants(db, subject)
  const names: Record<string, RefNode> = {}
  const elsewhere = new Map<string, { ref: RefNode; count: number }>()
  for (const column of await loadProjectCatalogColumns(db, subject, table.projectId, grants)) {
    if (column.tableId === tableId) names[column.columnName] = { columnId: column.columnId }
    else {
      const seen = elsewhere.get(column.columnName)
      if (seen) seen.count += 1
      else elsewhere.set(column.columnName, { ref: { tableId: column.tableId, columnId: column.columnId }, count: 1 })
    }
    names[`${column.tableName}.${column.columnName}`] = { tableId: column.tableId, columnId: column.columnId }
  }
  for (const [name, seen] of elsewhere) {
    if (seen.count === 1 && !names[name]) names[name] = seen.ref
  }
  return { table, names: bindCellNames(expression, names), grants }
}

async function rowsForBrackets(db: AppDatabase, asks: { tableName: string; rowNumber: number }[], catalog: BracketCatalog) {
  const rows: BracketCatalog['rows'] = []
  for (const ask of asks) {
    const column = catalog.columns.find((item) => item.tableName === ask.tableName)
    if (!column) continue
    const [meta] = await db.select({ mirrorOfTableId: tables.mirrorOfTableId }).from(tables).where(eq(tables.id, column.tableId)).limit(1)
    const dataTableId = meta?.mirrorOfTableId ?? column.tableId
    const [row] = await db
      .select()
      .from(tableRows)
      .where(and(eq(tableRows.tableId, dataTableId), eq(tableRows.rowNumber, ask.rowNumber)))
      .limit(1)
    if (row) rows.push({ tableId: row.tableId, rowNumber: row.rowNumber, rowId: row.id })
  }
  return rows
}

function everyRowMessage(ref: RefNode, catalog: BracketCatalog) {
  const column = catalog.columns.find((item) => item.columnId === ref.columnId && (!ref.tableId || item.tableId === ref.tableId))
  const label = column ? `${column.tableName} -> ${column.name}` : 'That column'
  return `${label} is every row. Choose one row, or wrap it in SUM.`
}

async function compileFormula(db: AppDatabase, subject: Subject, tableId: string, expression: string) {
  const { names } = await namesFor(db, subject, tableId, expression)
  const catalog = await bracketCatalog(db, subject, tableId)
  let asks: { tableName: string; rowNumber: number }[]
  try {
    asks = bracketRowAsks(expression)
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : 'Invalid formula')
  }
  catalog.rows = await rowsForBrackets(db, asks, catalog)
  let canonical: string
  try {
    canonical = ownRowFormula(canonicalize(resolveBrackets(expression, catalog), names), tableId)
  } catch (error) {
    throw badRequest(error instanceof Error ? error.message : 'Invalid formula')
  }
  const ast = parseFormula(canonical)
  const listed = wholeColumnInMath(ast)
  if (listed) throw badRequest(everyRowMessage(listed, catalog))
  return { canonical, ast, catalog }
}

export async function compileCondition(db: AppDatabase, subject: Subject, tableId: string, expression: string) {
  const { canonical, ast, catalog } = await compileFormula(db, subject, tableId, expression)
  const block = conditionBlock(ast)
  if (!block) return canonical
  if (block === 'lookup') throw badRequest('LOOKUP is not available in a condition')
  if (block === 'relation') throw badRequest('A link to another table is not available in a condition')
  if (block === 'cell') throw badRequest('A condition can only read this row')
  const ref = collectRefs(ast).find((item) => item.tableId || item.rowId)
  throw badRequest(ref ? everyRowMessage(ref, catalog) : 'That column is every row. Choose one row, or wrap it in SUM.')
}

function formatColor(value: unknown) {
  if (value == null || value === '') return undefined
  if (typeof value !== 'string') throw badRequest('Invalid color')
  const name = swatchName(value)
  if (name) return name
  if (/^#[0-9a-fA-F]{6}$/.test(value)) return value.toLowerCase()
  throw badRequest('Invalid color')
}

export async function canonicalizeFormatRules(db: AppDatabase, subject: Subject, tableId: string, rules: unknown) {
  if (!Array.isArray(rules)) throw badRequest('Invalid format rules')
  const prepared: FormatRule[] = []
  for (const raw of rules) {
    if (!raw || typeof raw !== 'object') throw badRequest('Invalid format rule')
    const rule = raw as FormatRule
    const expression = typeof rule.expression === 'string' ? rule.expression.trim() : ''
    if (expression) {
      const color = formatColor(rule.style?.color)
      const background = formatColor(rule.style?.background)
      if (!color && !background) throw badRequest('A condition needs a color')
      prepared.push({
        id: typeof rule.id === 'string' && rule.id ? rule.id : crypto.randomUUID(),
        scope: 'cell',
        columnId: typeof rule.columnId === 'string' ? rule.columnId : undefined,
        expression: await compileCondition(db, subject, tableId, expression),
        style: { ...(color ? { color } : {}), ...(background ? { background } : {}) },
      })
      continue
    }
    prepared.push({
      id: typeof rule.id === 'string' && rule.id ? rule.id : crypto.randomUUID(),
      scope: rule.scope === 'row' ? 'row' : 'cell',
      columnId: typeof rule.columnId === 'string' ? rule.columnId : undefined,
      operator: typeof rule.operator === 'string' ? rule.operator : 'eq',
      value: rule.value,
      valueTo: rule.valueTo,
      style: rule.style && typeof rule.style === 'object' ? rule.style : {},
    })
  }
  return prepared
}

function deniedRowIds(grants: Grant[]) {
  return new Set(
    grants
      .filter((grant) => grant.resourceType === 'row' && grant.action === 'view' && grant.effect === 'deny' && grant.resourceId)
      .map((grant) => String(grant.resourceId)),
  )
}

function sameValue(left: FormulaValue, right: FormulaValue) {
  return matchesCriterion(left, right)
}

type FormulaBudget = { steps: number; depth: number }

function freshBudget(): FormulaBudget {
  return { steps: 0, depth: 0 }
}

class ValueMap {
  private columns = new Map<string, LoadedColumn | null>()
  private tagNames = new Map<string, Map<string, string>>()
  private statusNames = new Map<string, Map<string, string>>()
  private userNames = new Map<string, string>()
  private titles = new Map<string, string | null>()
  private series = new Map<string, FormulaValue[]>()
  private denied?: Set<string>
  private chainDepths = new Map<string, number>()
  private chainVisiting = new Set<string>()

  constructor(
    private db: AppDatabase,
    private subject: Subject,
    private stack: Set<string>,
    readonly budget: FormulaBudget = freshBudget(),
  ) {}

  /** Rows hidden from this subject by a row-level view deny; formulas must not read them. */
  async deniedRows() {
    if (!this.denied) this.denied = deniedRowIds(await resolveGrants(this.db, this.subject))
    return this.denied
  }

  async column(columnId: string) {
    if (this.columns.has(columnId)) return this.columns.get(columnId) ?? null
    const [row] = await this.db.select().from(tableColumns).where(eq(tableColumns.id, columnId)).limit(1)
    if (!row) {
      this.columns.set(columnId, null)
      return null
    }
    const columns = await loadColumns(this.db, row.tableId)
    const loaded = columns.find((item) => item.id === columnId) ?? null
    this.columns.set(columnId, loaded)
    return loaded
  }

  async label(column: LoadedColumn, id: string) {
    const option = column.options?.find((item) => item.id === id)
    if (option) return option.label
    if (column.type === 'tags') {
      const names = await this.tagMap(column.tableId)
      return names.get(id) ?? id
    }
    if (column.type === 'status') {
      const names = await this.statusMap(column.tableId)
      return names.get(id) ?? id
    }
    if (column.type === 'user') {
      if (!this.userNames.has(id)) {
        const [user] = await this.db.select().from(users).where(eq(users.id, id)).limit(1)
        this.userNames.set(id, user?.username ?? id)
      }
      return this.userNames.get(id) ?? id
    }
    return id
  }

  private async tagMap(tableId: string) {
    const cached = this.tagNames.get(tableId)
    if (cached) return cached
    const rows = await this.db.select().from(tableTags).where(eq(tableTags.tableId, tableId))
    const names = new Map(rows.map((row) => [row.id, row.name]))
    this.tagNames.set(tableId, names)
    return names
  }

  private async statusMap(tableId: string) {
    const cached = this.statusNames.get(tableId)
    if (cached) return cached
    const rows = await this.db.select().from(tableStatuses).where(eq(tableStatuses.tableId, tableId))
    const names = new Map(rows.map((row) => [row.id, row.name]))
    this.statusNames.set(tableId, names)
    return names
  }

  async rowTitle(rowId: string) {
    if (this.titles.has(rowId)) return this.titles.get(rowId) ?? null
    const [row] = await this.db.select().from(tableRows).where(eq(tableRows.id, rowId)).limit(1)
    if (!row) {
      this.titles.set(rowId, null)
      return null
    }
    const columns = await loadColumns(this.db, row.tableId)
    const title = columns.find((column) => textTypes.has(column.type) && column.type !== 'date' && column.type !== 'datetime')
    let label = String(row.rowNumber || row.id)
    if (title) {
      const [cell] = await this.db
        .select()
        .from(tableCells)
        .where(and(eq(tableCells.columnId, title.id), eq(tableCells.rowId, rowId)))
        .limit(1)
      const value = readCell(title, cell)
      if (typeof value === 'string' && value) label = value
    }
    this.titles.set(rowId, label)
    return label
  }

  async present(column: LoadedColumn, raw: unknown): Promise<FormulaValue> {
    if (column.type === 'media') return null
    if (raw == null || raw === '') return null
    if (column.type === 'number' || column.type === 'currency') return typeof raw === 'number' ? raw : null
    if (column.type === 'checkbox') return raw === true
    if (
      column.type === 'tags' ||
      column.type === 'multi_select' ||
      column.type === 'user' ||
      (column.type === 'select' && selectColumnMultiple(column))
    ) {
      const ids = Array.isArray(raw) ? raw.map(String) : []
      const names: string[] = []
      for (const id of ids) names.push(await this.label(column, id))
      return names
    }
    if (column.type === 'status' || column.type === 'select' || column.type === 'radio') return this.label(column, String(raw))
    if (column.type === 'relation') return this.rowTitle(String(raw))
    if (isDateRangeValue(raw)) return [raw.from, raw.to]
    if (typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') return raw
    return null
  }

  /**
   * How many formula columns this cell reads, including itself only when it
   * reads another formula. A cached child still counts, so the limit does not
   * depend on which formula is calculated first.
   */
  async chainDepth(columnId: string, rowId: string): Promise<number> {
    const key = `${columnId}:${rowId}`
    const known = this.chainDepths.get(key)
    if (known != null) return known
    if (this.chainVisiting.has(key)) return 0
    this.chainVisiting.add(key)
    try {
      const column = await this.column(columnId)
      if (!column || column.type !== 'formula') {
        this.chainDepths.set(key, 0)
        return 0
      }
      const [formula] = await this.db
        .select()
        .from(formulas)
        .where(and(eq(formulas.columnId, columnId), eq(formulas.rowId, rowId)))
        .limit(1)
      if (!formula) {
        this.chainDepths.set(key, 0)
        return 0
      }
      let deepest = 0
      let readsFormula = false
      for (const ref of collectRefs(formula.ast as AstNode)) {
        if (ref.tableId && !ref.rowId) continue
        const child = await this.column(ref.columnId)
        if (!child || child.type !== 'formula') continue
        readsFormula = true
        const childDepth = await this.chainDepth(ref.columnId, ref.rowId ?? rowId)
        if (childDepth > deepest) deepest = childDepth
      }
      const depth = readsFormula ? deepest + 1 : 0
      this.chainDepths.set(key, depth)
      return depth
    } finally {
      this.chainVisiting.delete(key)
    }
  }

  async cell(column: LoadedColumn, rowId: string): Promise<FormulaValue> {
    if (!(await canReadColumn(this.db, this.subject, column.id))) return { error: '#REF' }
    if ((await this.deniedRows()).has(rowId)) return { error: '#REF' }
    if (column.type === 'row_id') {
      const [row] = await this.db.select().from(tableRows).where(eq(tableRows.id, rowId)).limit(1)
      if (!row) return null
      return column.config.style === 'uuid' ? row.id : String(row.rowNumber ?? '')
    }
    if (column.type === 'formula') {
      if (this.budget.depth >= LIMITS.maxDependencyDepth) return { error: '#LIM' }
      const [formula] = await this.db
        .select()
        .from(formulas)
        .where(and(eq(formulas.columnId, column.id), eq(formulas.rowId, rowId)))
        .limit(1)
      if (!formula) return null
      this.budget.depth += 1
      try {
        return await evaluateStored(this.db, this.subject, formula.id, rowId, this.stack, this.budget)
      } finally {
        this.budget.depth -= 1
      }
    }
    const [cell] = await this.db
      .select()
      .from(tableCells)
      .where(and(eq(tableCells.columnId, column.id), eq(tableCells.rowId, rowId)))
      .limit(1)
    return this.present(column, readCell(column, cell))
  }

  async columnSeries(column: LoadedColumn): Promise<FormulaValue[]> {
    const cached = this.series.get(column.id)
    if (cached) return cached
    if (!(await canReadColumn(this.db, this.subject, column.id))) return [{ error: '#REF' }]
    const denied = await this.deniedRows()
    const rows = (
      await this.db
        .select({ id: tableRows.id, rowNumber: tableRows.rowNumber })
        .from(tableRows)
        .where(eq(tableRows.tableId, column.tableId))
        .orderBy(asc(tableRows.position))
    ).filter((row) => !denied.has(row.id))
    let values: FormulaValue[]
    if (column.type === 'row_id') {
      values = rows.map((row) => (column.config.style === 'uuid' ? row.id : String(row.rowNumber ?? '')))
    } else if (column.type === 'formula') {
      if (this.budget.depth >= LIMITS.maxDependencyDepth) {
        values = rows.map(() => ({ error: '#LIM' as const }))
      } else {
        this.budget.depth += 1
        try {
          const stored = await this.db.select().from(formulas).where(eq(formulas.columnId, column.id))
          const results = await evaluateFormulasForRows(this.db, this.subject, stored, {
            stack: this.stack,
            budget: this.budget,
          })
          values = rows.map((row) => results.get(formulaCellKey(row.id, column.id)) ?? null)
        } finally {
          this.budget.depth -= 1
        }
      }
    } else if (column.type === 'number' || column.type === 'currency') {
      const cells = await this.db
        .select({ rowId: tableCells.rowId, valueNumber: tableCells.valueNumber })
        .from(tableCells)
        .where(eq(tableCells.columnId, column.id))
      const byRow = new Map(cells.map((cell) => [cell.rowId, cell.valueNumber]))
      values = rows.map((row) => {
        const value = byRow.get(row.id)
        return value == null ? null : Number(value)
      })
    } else {
      const cells = await this.db.select().from(tableCells).where(eq(tableCells.columnId, column.id))
      const byRow = new Map(cells.map((cell) => [cell.rowId, cell]))
      values = []
      for (const row of rows) values.push(await this.present(column, readCell(column, byRow.get(row.id))))
    }
    this.series.set(column.id, values)
    return values
  }

  async foldedAggregate(ref: RefNode, op: string): Promise<number | undefined> {
    if (!ref.tableId || ref.rowId || !ref.columnId) return undefined
    const column = await this.column(ref.columnId)
    if (!column || (column.type !== 'number' && column.type !== 'currency')) return undefined
    if (!(await canReadColumn(this.db, this.subject, column.id))) return undefined
    const [stats] = await formulaRows<{ total: string | number | null; filled: string | number | null; minimum: string | number | null; maximum: string | number | null }>(
      this.db,
      sql`SELECT coalesce(sum(value_number), 0) AS total,
             count(value_number) AS filled,
             min(value_number) AS minimum,
             max(value_number) AS maximum
          FROM table_cells c
          WHERE c.column_id = ${column.id}::uuid
            AND ${rowViewDenied(this.subject.kind, this.subject.id, sql`c.row_id`)}`,
    )
    const total = Number(stats?.total ?? 0)
    const filled = Number(stats?.filled ?? 0)
    if (op === 'SUM') return total
    if (op === 'COUNT' || op === 'COUNTA') return filled
    if (op === 'MIN') return stats?.minimum == null ? 0 : Number(stats.minimum)
    if (op === 'MAX') return stats?.maximum == null ? 0 : Number(stats.maximum)
    if (op === 'AVERAGE') return filled === 0 ? undefined : total / filled
    return undefined
  }
}

export async function saveFormula(db: AppDatabase, subject: Subject, columnId: string, expression: string, rowId?: string, notify = true) {
  const [column] = await db.select().from(tableColumns).where(eq(tableColumns.id, columnId)).limit(1)
  if (!column) throw badRequest('Unknown column')
  await requireTable(db, subject, column.tableId, 'edit')
  if (!expression.trim()) {
    const existing = await db
      .select({ rowId: formulas.rowId })
      .from(formulas)
      .where(rowId ? and(eq(formulas.columnId, column.id), eq(formulas.rowId, rowId)) : eq(formulas.columnId, column.id))
    if (rowId) await db.delete(formulas).where(and(eq(formulas.columnId, column.id), eq(formulas.rowId, rowId)))
    else await db.delete(formulas).where(eq(formulas.columnId, column.id))
    await refreshDependentFormulas(
      db,
      subject,
      existing.map((item) => ({ tableId: column.tableId, columnId: column.id, rowId: item.rowId })),
      [],
      { publish: false },
    )
    if (notify) await publishTableSignal(db, subject.id, column.tableId, 'rows.changed')
    return { id: null, canonical: '', cycle: false }
  }
  const { canonical, ast } = await compileFormula(db, subject, column.tableId, expression)
  const refs = collectRefs(ast)
  const crosses = refs.some((ref) => ref.tableId && ref.tableId !== column.tableId)
  const usesClock = await expressionUsesClock(db, ast, refs)
  const rows = rowId
    ? await db.select().from(tableRows).where(and(eq(tableRows.id, rowId), eq(tableRows.tableId, column.tableId))).limit(1)
    : await db.select().from(tableRows).where(eq(tableRows.tableId, column.tableId)).orderBy(asc(tableRows.position))
  if (rowId && rows.length === 0) throw badRequest('Unknown row')
  let first: { id: string; cycle: boolean } | null = null
  const saved: (typeof formulas.$inferSelect)[] = []
  const graph = await loadFormulaGraph(db, [column.id, ...refs.map((ref) => ref.columnId)])
  for (const row of rows) {
    const cycle = placeFormula(graph, column.id, row.id, refs)
    await db.delete(formulas).where(and(eq(formulas.columnId, column.id), eq(formulas.rowId, row.id)))
    const [formula] = await db
      .insert(formulas)
      .values({
        tableId: column.tableId,
        columnId: column.id,
        rowId: row.id,
        source: expression,
        canonical,
        ast: { ...ast, cycle } as never,
        crossesTables: crosses,
        usesClock,
      })
      .returning()
    if (refs.length) {
      await db.insert(formulaDependencies).values(
        refs.map((ref) => ({ formulaId: formula.id, tableId: ref.tableId ?? column.tableId, columnId: ref.columnId, rowId: ref.rowId ?? null })),
      )
    }
    saved.push(formula)
    first ??= { id: formula.id, cycle }
  }
  if (usesClock) await propagateClock(db, [column.id])
  if (saved.length > 0) {
    await evaluateFormulasForRows(db, subject, saved)
    await refreshDependentFormulas(
      db,
      subject,
      saved.flatMap((formula) =>
        formula.columnId ? [{ tableId: formula.tableId, columnId: formula.columnId, rowId: formula.rowId }] : [],
      ),
      [],
      { publish: false },
    )
  }
  if (notify) await publishTableSignal(db, subject.id, column.tableId, 'rows.changed')
  return { id: first?.id ?? null, canonical, cycle: first?.cycle ?? false }
}

export async function fillFormulas(
  db: AppDatabase,
  subject: Subject,
  tableId: string,
  input: { columnId: string; sourceRowId: string; rowIds: string[] },
) {
  const table = await requireTable(db, subject, tableId, 'edit')
  const [column] = await db
    .select()
    .from(tableColumns)
    .where(and(eq(tableColumns.id, input.columnId), eq(tableColumns.tableId, table.id)))
    .limit(1)
  if (!column || column.type !== 'formula') throw badRequest('Unknown column')
  const targets = [...new Set(input.rowIds.filter((id) => id && id !== input.sourceRowId))]
  if (targets.length === 0) return { expression: '', previous: [] as { rowId: string; source: string }[] }
  if (targets.length > 500) throw badRequest('Bulk updates are limited to 500 cells')
  const rows = await db
    .select({ id: tableRows.id })
    .from(tableRows)
    .where(and(eq(tableRows.tableId, table.id), inArray(tableRows.id, [input.sourceRowId, ...targets])))
  const found = new Set(rows.map((row) => row.id))
  if (!found.has(input.sourceRowId) || targets.some((id) => !found.has(id))) throw badRequest('Unknown row')
  const stored = await db
    .select()
    .from(formulas)
    .where(and(eq(formulas.columnId, column.id), inArray(formulas.rowId, [input.sourceRowId, ...targets])))
  const expression = stored.find((item) => item.rowId === input.sourceRowId)?.source ?? ''
  const previous = targets.map((rowId) => ({
    rowId,
    source: stored.find((item) => item.rowId === rowId)?.source ?? '',
  }))
  await db.transaction(async (tx) => {
    for (const rowId of targets) {
      await saveFormula(tx, subject, column.id, expression, rowId, false)
    }
  })
  await publishTableSignal(db, subject.id, table.id, 'rows.changed')
  return { expression, previous }
}

export async function readCellFormula(db: AppDatabase, subject: Subject, rowId: string, columnId: string) {
  const [column] = await db.select().from(tableColumns).where(eq(tableColumns.id, columnId)).limit(1)
  if (!column) throw badRequest('Unknown column')
  await requireTable(db, subject, column.tableId, 'view')
  const [formula] = await db
    .select()
    .from(formulas)
    .where(and(eq(formulas.columnId, columnId), eq(formulas.rowId, rowId)))
    .limit(1)
  if (!formula?.canonical) return { source: formula?.source ?? '' }
  try {
    const catalog = await bracketCatalog(db, subject, column.tableId)
    const ast = parseFormula(formula.canonical)
    const rowIds = [...new Set(collectRefs(ast).flatMap((ref) => (ref.rowId ? [ref.rowId] : [])))]
    if (rowIds.length) {
      const found = await db.select().from(tableRows).where(inArray(tableRows.id, rowIds))
      catalog.rows = found.map((row) => ({ tableId: row.tableId, rowNumber: row.rowNumber, rowId: row.id }))
    }
    return { source: displayFormula(formula.canonical, catalog) ?? formula.source }
  } catch {
    return { source: formula.source }
  }
}

type FormulaGraph = Map<string, string[]>

/**
 * Loads the stored formula dependency graph reachable from `columnIds`, one query per level of columns, keyed
 * by `columnId:rowId`. A dependency without a row points at the same row as the formula that holds it.
 */
async function loadFormulaGraph(db: AppDatabase, columnIds: string[]) {
  const graph: FormulaGraph = new Map()
  const loaded = new Set<string>()
  let pending = [...new Set(columnIds)]
  while (pending.length) {
    for (const id of pending) loaded.add(id)
    const edges = await db
      .select({
        columnId: formulas.columnId,
        rowId: formulas.rowId,
        dependsOnColumn: formulaDependencies.columnId,
        dependsOnRow: formulaDependencies.rowId,
      })
      .from(formulas)
      .leftJoin(formulaDependencies, eq(formulaDependencies.formulaId, formulas.id))
      .where(inArray(formulas.columnId, pending))
    const discovered = new Set<string>()
    for (const edge of edges) {
      if (!edge.columnId) continue
      const key = `${edge.columnId}:${edge.rowId}`
      const targets = graph.get(key) ?? []
      graph.set(key, targets)
      if (!edge.dependsOnColumn) continue
      targets.push(`${edge.dependsOnColumn}:${edge.dependsOnRow ?? edge.rowId}`)
      if (!loaded.has(edge.dependsOnColumn)) discovered.add(edge.dependsOnColumn)
    }
    pending = [...discovered]
  }
  return graph
}

/** Replaces the graph entry of `columnId:rowId` with `refs` and reports whether that closes a cycle. */
function placeFormula(graph: FormulaGraph, columnId: string, rowId: string, refs: RefNode[]) {
  const self = `${columnId}:${rowId}`
  const next = refs.map((ref) => `${ref.columnId}:${ref.rowId ?? rowId}`)
  graph.set(self, next)
  const seen = new Set<string>()
  const stack = [...next]
  for (let current = stack.pop(); current !== undefined; current = stack.pop()) {
    if (current === self) return true
    if (seen.has(current)) continue
    seen.add(current)
    stack.push(...(graph.get(current) ?? []))
  }
  return false
}

async function canReadColumn(db: AppDatabase, subject: Subject, columnId: string) {
  const [column] = await db.select().from(tableColumns).where(eq(tableColumns.id, columnId)).limit(1)
  if (!column) return false
  const [table] = await db.select().from(tables).where(eq(tables.id, column.tableId)).limit(1)
  if (!table) return false
  const grants = await resolveGrants(db, subject)
  return allows(subject, grants, 'view', { type: 'column', id: column.id, parents: { table: table.id, project: table.projectId } })
    && allows(subject, grants, 'view', { type: 'table', id: table.id, parents: { project: table.projectId } })
}

function refKey(ref: RefNode, rowId: string) {
  if (ref.tableId && !ref.rowId) return `${ref.tableId}|${ref.columnId}|*`
  return `${ref.tableId ?? ''}|${ref.columnId}|${ref.rowId ?? rowId}`
}

async function preload(map: ValueMap, ast: AstNode, rowId: string, values: Map<string, FormulaValue>) {
  for (const ref of collectRefs(ast)) {
    const key = refKey(ref, rowId)
    if (values.has(key)) continue
    const column = await map.column(ref.columnId)
    if (!column) {
      values.set(key, { error: '#REF' })
      continue
    }
    if (ref.tableId && !ref.rowId) {
      values.set(key, await map.columnSeries(column))
      continue
    }
    values.set(key, await map.cell(column, ref.rowId ?? rowId))
  }
}

function callsNamed(node: AstNode, name: string, into: Extract<AstNode, { type: 'call' }>[] = []) {
  if (node.type === 'call') {
    if (node.name === name) into.push(node)
    node.args.forEach((arg) => callsNamed(arg, name, into))
  } else if (node.type === 'unary') callsNamed(node.expr, name, into)
  else if (node.type === 'binary') {
    callsNamed(node.left, name, into)
    callsNamed(node.right, name, into)
  } else if (node.type === 'program') {
    for (const declaration of node.declarations) {
      if (declaration.kind === 'var') callsNamed(declaration.binding.expr, name, into)
      else {
        for (const param of declaration.fn.params) {
          if (param.fallback) callsNamed(param.fallback, name, into)
        }
        for (const local of declaration.fn.locals) callsNamed(local.expr, name, into)
        callsNamed(declaration.fn.body, name, into)
      }
    }
    callsNamed(node.body, name, into)
  }
  return into
}

function isRefError(value: FormulaValue) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'error' in value
}

const FOLDABLE = new Set(['SUM', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'COUNTA'])

async function formulaRows<T extends Record<string, unknown>>(db: AppDatabase, query: SQL): Promise<T[]> {
  const result = await db.execute(query)
  if (Array.isArray(result)) return result as T[]
  return ((result as { rows?: T[] }).rows ?? []) as T[]
}

async function foldSimpleAggregates(map: ValueMap, node: AstNode): Promise<AstNode> {
  if (node.type === 'call') {
    const args: AstNode[] = []
    for (const arg of node.args) args.push(await foldSimpleAggregates(map, arg))
    const arg = args[0]
    if (args.length === 1 && arg?.type === 'ref' && FOLDABLE.has(node.name)) {
      const folded = await map.foldedAggregate(arg.ref, node.name)
      if (folded !== undefined) return { type: 'number', value: folded }
    }
    return { ...node, args }
  }
  if (node.type === 'unary') return { ...node, expr: await foldSimpleAggregates(map, node.expr) }
  if (node.type === 'binary') {
    return {
      ...node,
      left: await foldSimpleAggregates(map, node.left),
      right: await foldSimpleAggregates(map, node.right),
    }
  }
  if (node.type === 'program') {
    const declarations = []
    for (const declaration of node.declarations) {
      if (declaration.kind === 'var') {
        declarations.push({
          kind: 'var' as const,
          binding: { ...declaration.binding, expr: await foldSimpleAggregates(map, declaration.binding.expr) },
        })
        continue
      }
      const params = []
      for (const param of declaration.fn.params) {
        params.push(
          param.fallback
            ? { ...param, fallback: await foldSimpleAggregates(map, param.fallback) }
            : param,
        )
      }
      const locals = []
      for (const local of declaration.fn.locals) {
        locals.push({ ...local, expr: await foldSimpleAggregates(map, local.expr) })
      }
      declarations.push({
        kind: 'function' as const,
        fn: {
          ...declaration.fn,
          params,
          locals,
          body: await foldSimpleAggregates(map, declaration.fn.body),
        },
      })
    }
    return { ...node, declarations, body: await foldSimpleAggregates(map, node.body) }
  }
  return node
}

type EvalBag = {
  values: Map<string, FormulaValue>
  series: Map<string, FormulaValue[]>
  criteria: Map<string, FormulaValue[]>
  columnTables: Map<string, string>
  related: Map<string, FormulaValue>
}

type Narrowed = { ast: AstNode } | { value: FormulaValue }

function emptyBag(): EvalBag {
  return {
    values: new Map(),
    series: new Map(),
    criteria: new Map(),
    columnTables: new Map(),
    related: new Map(),
  }
}

function formulaContext(map: ValueMap, rowId: string, bag: EvalBag) {
  return {
    budget: map.budget,
    clock: () => new Date(),
    range: () => [{ error: '#REF' as const }],
    lookup: (_tableId: string, matchColumnId: string, needle: FormulaValue, resultColumnId: string) => {
      const criteria = bag.series.get(matchColumnId)
      const amounts = bag.series.get(resultColumnId)
      if (!criteria || !amounts || criteria.some(isRefError)) return { error: '#REF' as const }
      const index = criteria.findIndex((item) => sameValue(item, needle))
      if (index < 0) return { error: '#N/A' as const }
      return amounts[index] ?? null
    },
    relation: (fromColumnId: string, toColumnId: string) => bag.related.get(`${fromColumnId}:${toColumnId}`) ?? { error: '#N/A' as const },
    column: (ref: RefNode) => bag.criteria.get(ref.columnId) ?? { error: '#REF' as const },
    sumifTablesDiffer: (criteriaRef: RefNode, numbersRef: RefNode) => {
      const left = bag.columnTables.get(criteriaRef.columnId)
      const right = bag.columnTables.get(numbersRef.columnId)
      return Boolean(left && right && left !== right)
    },
    get: (ref: RefNode) => {
      const key = refKey(ref, rowId)
      if (!bag.values.has(key)) return { error: '#REF' as const }
      return bag.values.get(key) ?? null
    },
  }
}

async function loadCallResources(db: AppDatabase, map: ValueMap, node: AstNode, rowId: string, bag: EvalBag) {
  for (const call of callsNamed(node, 'LOOKUP')) {
    for (const arg of [call.args[0], call.args[2]]) {
      if (!arg || arg.type !== 'ref' || !arg.ref.tableId) continue
      const column = await map.column(arg.ref.columnId)
      if (!column) continue
      bag.series.set(arg.ref.columnId, await map.columnSeries(column))
    }
  }
  for (const call of [...callsNamed(node, 'COUNTIF'), ...callsNamed(node, 'SUMIF')]) {
    const indexes = call.name === 'SUMIF' ? [0, 2] : [0]
    for (const index of indexes) {
      const arg = call.args[index]
      if (!arg || arg.type !== 'ref' || bag.criteria.has(arg.ref.columnId)) continue
      const column = await map.column(arg.ref.columnId)
      if (!column) continue
      bag.columnTables.set(column.id, column.tableId)
      bag.criteria.set(arg.ref.columnId, await map.columnSeries(column))
    }
  }
  for (const call of callsNamed(node, 'RELATION')) {
    const fromArg = call.args[0]
    const toArg = call.args[1]
    if (!fromArg || fromArg.type !== 'ref' || !toArg || toArg.type !== 'ref') continue
    const from = await map.column(fromArg.ref.columnId)
    const to = await map.column(toArg.ref.columnId)
    const key = `${fromArg.ref.columnId}:${toArg.ref.columnId}`
    if (!from || from.type !== 'relation' || !to) {
      bag.related.set(key, { error: '#VALUE' })
      continue
    }
    const relationId = String(from.config.relationId ?? '')
    if (!relationId) {
      bag.related.set(key, null)
      continue
    }
    const denied = await map.deniedRows()
    const links = (
      await db
        .select()
        .from(relationRecords)
        .where(and(eq(relationRecords.relationId, relationId), eq(relationRecords.fromRowId, rowId)))
    ).filter((link) => !denied.has(link.toRowId))
    if (links.length === 0) {
      bag.related.set(key, null)
      continue
    }
    const linked: FormulaValue[] = []
    for (const link of links) linked.push(await map.cell(to, link.toRowId))
    bag.related.set(key, linked.some(isRefError) ? { error: '#REF' } : linked.length === 1 ? linked[0] : linked)
  }
}

function conditionFlag(value: FormulaValue): boolean | FormulaValue {
  if (isFormulaError(value) || Array.isArray(value)) return isFormulaError(value) ? value : { error: '#VALUE' }
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  return false
}

/** Loads and evaluates only the condition, so the branch that will not run is never read. */
async function takenFlag(db: AppDatabase, map: ValueMap, node: AstNode, rowId: string, bag: EvalBag) {
  const folded = await foldSimpleAggregates(map, node)
  await preload(map, folded, rowId, bag.values)
  await loadCallResources(db, map, folded, rowId, bag)
  return conditionFlag(runFormula(folded, formulaContext(map, rowId, bag)))
}

function needsFormulaScope(node: AstNode, fns: ReadonlySet<string>): boolean {
  if (node.type === 'var' || node.type === 'param' || node.type === 'omit' || node.type === 'program') return true
  if (node.type === 'unary') return needsFormulaScope(node.expr, fns)
  if (node.type === 'binary') return needsFormulaScope(node.left, fns) || needsFormulaScope(node.right, fns)
  if (node.type === 'call') return fns.has(node.name) || node.args.some((arg) => needsFormulaScope(arg, fns))
  return false
}

function literalNode(value: FormulaValue): AstNode | null {
  if (typeof value === 'number' && Number.isFinite(value)) return { type: 'number', value }
  if (typeof value === 'string') return { type: 'string', value }
  if (typeof value === 'boolean') return { type: 'bool', value }
  return null
}

async function narrowAst(
  db: AppDatabase,
  map: ValueMap,
  node: AstNode,
  rowId: string,
  bag: EvalBag,
  fns: ReadonlySet<string> = new Set(),
): Promise<Narrowed> {
  if (node.type === 'program') {
    const names = new Set(fns)
    for (const declaration of node.declarations) {
      if (declaration.kind === 'function') names.add(declaration.fn.name)
    }
    const declarations = []
    for (const declaration of node.declarations) {
      if (declaration.kind === 'var') {
        declarations.push({
          kind: 'var' as const,
          binding: { ...declaration.binding, expr: await narrowPiece(db, map, declaration.binding.expr, rowId, bag, names) },
        })
        continue
      }
      const params = []
      for (const param of declaration.fn.params) {
        params.push(
          param.fallback
            ? { ...param, fallback: await narrowPiece(db, map, param.fallback, rowId, bag, names) }
            : param,
        )
      }
      const locals = []
      for (const local of declaration.fn.locals) {
        locals.push({ ...local, expr: await narrowPiece(db, map, local.expr, rowId, bag, names) })
      }
      declarations.push({
        kind: 'function' as const,
        fn: {
          ...declaration.fn,
          params,
          locals,
          body: await narrowPiece(db, map, declaration.fn.body, rowId, bag, names),
        },
      })
    }
    return { ast: { ...node, declarations, body: await narrowPiece(db, map, node.body, rowId, bag, names) } }
  }
  if (node.type === 'unary') {
    const expr = await narrowAst(db, map, node.expr, rowId, bag, fns)
    if ('value' in expr) return expr
    return { ast: { ...node, expr: expr.ast } }
  }
  if (node.type === 'binary') {
    const left = await narrowAst(db, map, node.left, rowId, bag, fns)
    if ('value' in left) return left
    const right = await narrowAst(db, map, node.right, rowId, bag, fns)
    if ('value' in right) return right
    return { ast: { ...node, left: left.ast, right: right.ast } }
  }
  if (node.type !== 'call') return { ast: node }
  if ((node.name === 'IF' || node.name === 'IFNOT') && node.args[0] && needsFormulaScope(node.args[0], fns)) {
    return { ast: { ...node, args: await Promise.all(node.args.map((arg) => narrowPiece(db, map, arg, rowId, bag, fns))) } }
  }
  if (node.name === 'IFS' && node.args.some((arg, index) => index % 2 === 0 && needsFormulaScope(arg, fns))) {
    return { ast: { ...node, args: await Promise.all(node.args.map((arg) => narrowPiece(db, map, arg, rowId, bag, fns))) } }
  }
  if (node.name === 'IF' || node.name === 'IFNOT') {
    const conditionNode = node.args[0]
    const thenNode = node.args[1]
    if (!conditionNode || !thenNode || node.args.length > 3) return { ast: node }
    const condition = await narrowAst(db, map, conditionNode, rowId, bag, fns)
    if ('value' in condition) return condition
    const flag = await takenFlag(db, map, condition.ast, rowId, bag)
    if (typeof flag !== 'boolean') return { value: flag }
    const takeThen = node.name === 'IF' ? flag : !flag
    const branch = takeThen ? thenNode : node.args[2]
    if (!branch) return { ast: { type: 'bool', value: false } }
    return narrowAst(db, map, branch, rowId, bag, fns)
  }
  if (node.name === 'IFS') {
    if (node.args.length < 2 || node.args.length % 2 !== 0) return { ast: node }
    for (let index = 0; index < node.args.length; index += 2) {
      const conditionNode = node.args[index]
      const resultNode = node.args[index + 1]
      if (!conditionNode || !resultNode) return { value: { error: '#N/A' } }
      const condition = await narrowAst(db, map, conditionNode, rowId, bag, fns)
      if ('value' in condition) return condition
      const flag = await takenFlag(db, map, condition.ast, rowId, bag)
      if (typeof flag !== 'boolean') return { value: flag }
      if (flag) return narrowAst(db, map, resultNode, rowId, bag, fns)
    }
    return { value: { error: '#N/A' } }
  }
  const args: AstNode[] = []
  for (const arg of node.args) {
    const narrowed = await narrowAst(db, map, arg, rowId, bag, fns)
    if ('value' in narrowed) return narrowed
    args.push(narrowed.ast)
  }
  return { ast: { ...node, args } }
}

async function narrowPiece(
  db: AppDatabase,
  map: ValueMap,
  node: AstNode,
  rowId: string,
  bag: EvalBag,
  fns: ReadonlySet<string>,
): Promise<AstNode> {
  const narrowed = await narrowAst(db, map, node, rowId, bag, fns)
  if (!('value' in narrowed) || isFormulaError(narrowed.value)) return 'value' in narrowed ? node : narrowed.ast
  return literalNode(narrowed.value) ?? node
}

export async function evaluateAst(db: AppDatabase, subject: Subject, ast: AstNode, rowId: string, stack = new Set<string>(), map?: ValueMap) {
  if ((ast as { cycle?: boolean }).cycle) return { error: '#CYCLE' as const }
  const shared = map ?? new ValueMap(db, subject, stack)
  const bag = emptyBag()
  const narrowed = await narrowAst(db, shared, ast, rowId, bag)
  if ('value' in narrowed) return narrowed.value
  const folded = await foldSimpleAggregates(shared, narrowed.ast)
  await preload(shared, folded, rowId, bag.values)
  await loadCallResources(db, shared, folded, rowId, bag)
  return runFormula(folded, formulaContext(shared, rowId, bag))
}

async function tableDependencyStamp(db: AppDatabase, tableId: string) {
  const [summary] = await db
    .select({ total: count(), latest: max(tableRows.updatedAt), versions: sum(tableRows.version) })
    .from(tableRows)
    .where(eq(tableRows.tableId, tableId))
  return `${tableId}:${Number(summary?.total ?? 0)}:${stampTime(summary?.latest)}:${summary?.versions ?? 0}`
}

type StampExpansion = {
  rowIds: Set<string>
  tableIds: Set<string>
  foreignTableIds: Set<string>
  labelColumnIds: Set<string>
  statusTableIds: Set<string>
  tagTableIds: Set<string>
  userColumnIds: Set<string>
  usesClock: boolean
  usesListCriterion: boolean
}

function astUsesClock(node: AstNode): boolean {
  return astHasCall(node, (name) => name === 'TODAY' || name === 'NOW')
}

function astUsesListCriterion(node: AstNode): boolean {
  return astHasCall(node, (name) => name === 'SUMIF' || name === 'COUNTIF' || name === 'LOOKUP')
}

function astHasCall(node: AstNode, match: (name: string) => boolean): boolean {
  switch (node.type) {
    case 'call':
      if (match(node.name)) return true
      return node.args.some((arg) => astHasCall(arg, match))
    case 'unary':
      return astHasCall(node.expr, match)
    case 'binary':
      return astHasCall(node.left, match) || astHasCall(node.right, match)
    case 'program':
      for (const declaration of node.declarations) {
        if (declaration.kind === 'var' && astHasCall(declaration.binding.expr, match)) return true
        if (declaration.kind === 'function') {
          for (const param of declaration.fn.params) {
            if (param.fallback && astHasCall(param.fallback, match)) return true
          }
          for (const local of declaration.fn.locals) {
            if (astHasCall(local.expr, match)) return true
          }
          if (astHasCall(declaration.fn.body, match)) return true
        }
      }
      return astHasCall(node.body, match)
    default:
      return false
  }
}

function emptyExpansion(): StampExpansion {
  return {
    rowIds: new Set(),
    tableIds: new Set(),
    foreignTableIds: new Set(),
    labelColumnIds: new Set(),
    statusTableIds: new Set(),
    tagTableIds: new Set(),
    userColumnIds: new Set(),
    usesClock: false,
    usesListCriterion: false,
  }
}

function noteLabelColumn(expanded: StampExpansion, column: { id: string; type: string; tableId: string }) {
  if (column.type === 'select' || column.type === 'radio' || column.type === 'multi_select') expanded.labelColumnIds.add(column.id)
  if (column.type === 'status') expanded.statusTableIds.add(column.tableId)
  if (column.type === 'tags') expanded.tagTableIds.add(column.tableId)
  if (column.type === 'user') expanded.userColumnIds.add(column.id)
}

async function expandStampDependencies(db: AppDatabase, roots: { ast: AstNode; rowId: string }[]) {
  const expanded = emptyExpansion()
  const seenFormula = new Set<string>()
  const seenWhole = new Set<string>()
  const queue: { ast: AstNode; rowId: string; depth: number }[] = roots.map((root) => ({ ...root, depth: 0 }))

  while (queue.length > 0) {
    const current = queue.shift()!
    expanded.rowIds.add(current.rowId)
    if (astUsesClock(current.ast)) expanded.usesClock = true
    if (astUsesListCriterion(current.ast)) expanded.usesListCriterion = true
    const refs = collectRefs(current.ast)
    const cellTargets: { columnId: string; rowId: string }[] = []
    const wholeColumnIds: string[] = []

    for (const ref of refs) {
      if (ref.rowId) expanded.rowIds.add(ref.rowId)
      if (ref.tableId) {
        expanded.tableIds.add(ref.tableId)
        expanded.foreignTableIds.add(ref.tableId)
      }
      if (ref.tableId && !ref.rowId) {
        if (!seenWhole.has(ref.columnId)) wholeColumnIds.push(ref.columnId)
        continue
      }
      const targetRowId = ref.rowId ?? current.rowId
      const key = `${ref.columnId}:${targetRowId}`
      if (seenFormula.has(key)) continue
      cellTargets.push({ columnId: ref.columnId, rowId: targetRowId })
    }

    // Evaluation uses this same depth, so a formula past it is not read and its inputs stay out of the stamp.
    if (current.depth >= LIMITS.maxDependencyDepth) continue

    const columnIds = [...new Set([...cellTargets.map((target) => target.columnId), ...wholeColumnIds])]
    const columns =
      columnIds.length > 0
        ? await db
            .select({ id: tableColumns.id, type: tableColumns.type, tableId: tableColumns.tableId })
            .from(tableColumns)
            .where(inArray(tableColumns.id, columnIds))
        : []
    const columnById = new Map(columns.map((column) => [column.id, column]))

    const pendingFormulas: { columnId: string; rowId: string; depth: number }[] = []
    for (const target of cellTargets) {
      const column = columnById.get(target.columnId)
      if (!column) continue
      noteLabelColumn(expanded, column)
      const key = `${target.columnId}:${target.rowId}`
      if (seenFormula.has(key) || column.type !== 'formula') continue
      seenFormula.add(key)
      pendingFormulas.push({ columnId: target.columnId, rowId: target.rowId, depth: current.depth + 1 })
    }

    if (pendingFormulas.length > 0) {
      const stored = await db
        .select({ ast: formulas.ast, columnId: formulas.columnId, rowId: formulas.rowId })
        .from(formulas)
        .where(
          or(
            ...pendingFormulas.map((item) =>
              and(eq(formulas.columnId, item.columnId), eq(formulas.rowId, item.rowId)),
            ),
          ),
        )
      const byKey = new Map(stored.map((formula) => [`${formula.columnId}:${formula.rowId}`, formula]))
      for (const item of pendingFormulas) {
        const formula = byKey.get(`${item.columnId}:${item.rowId}`)
        if (!formula?.ast) continue
        queue.push({ ast: formula.ast as AstNode, rowId: item.rowId, depth: item.depth })
      }
    }

    const wholeFormulas: { columnId: string; depth: number }[] = []
    for (const columnId of wholeColumnIds) {
      if (seenWhole.has(columnId)) continue
      seenWhole.add(columnId)
      const column = columnById.get(columnId)
      if (!column) continue
      noteLabelColumn(expanded, column)
      if (column.type !== 'formula') continue
      wholeFormulas.push({ columnId, depth: current.depth + 1 })
    }
    if (wholeFormulas.length > 0) {
      const stored = await db
        .select({ ast: formulas.ast, columnId: formulas.columnId, rowId: formulas.rowId })
        .from(formulas)
        .where(inArray(formulas.columnId, wholeFormulas.map((item) => item.columnId)))
      const depthOf = new Map(wholeFormulas.map((item) => [item.columnId, item.depth]))
      for (const formula of stored) {
        const key = `${formula.columnId}:${formula.rowId}`
        if (seenFormula.has(key) || !formula.ast || !formula.columnId) continue
        seenFormula.add(key)
        queue.push({
          ast: formula.ast as AstNode,
          rowId: formula.rowId,
          depth: depthOf.get(formula.columnId) ?? current.depth + 1,
        })
      }
    }
  }

  return expanded
}

function dependencyStampFromExpanded(
  rowVersions: Map<string, number>,
  tableStamps: Map<string, string>,
  expanded: { rowIds: Set<string>; tableIds: Set<string> },
) {
  const rowStamp = [...expanded.rowIds]
    .map((id) => `${id}:${rowVersions.get(id) ?? 0}`)
    .sort()
    .join(',')
  const tablesStamp = [...expanded.tableIds]
    .map((id) => tableStamps.get(id) ?? '')
    .sort()
    .join(',')
  return `${rowStamp}|${tablesStamp}`
}

function clockDay(now = new Date()) {
  return now.toISOString().slice(0, 10)
}

function composeVersionHash(
  expanded: StampExpansion,
  rowVersions: Map<string, number>,
  tableStamps: Map<string, string>,
  labelStamps: Map<string, string>,
  statusStamps: Map<string, string>,
  tagStamps: Map<string, string>,
  userStamp: string,
  day: string,
  updatedAt: string,
) {
  const base = dependencyStampFromExpanded(rowVersions, tableStamps, expanded)
  const labels = [
    ...[...expanded.labelColumnIds].sort().map((id) => labelStamps.get(id) ?? ''),
    ...[...expanded.statusTableIds].sort().map((id) => `status:${statusStamps.get(id) ?? ''}`),
    ...[...expanded.tagTableIds].sort().map((id) => `tag:${tagStamps.get(id) ?? ''}`),
    ...(expanded.userColumnIds.size > 0 ? [`user:${userStamp}`] : []),
  ].join(',')
  const clock = expanded.usesClock ? day : ''
  const listMatch = expanded.usesListCriterion ? 'ci' : ''
  return `${base}|${labels}|${clock}|${listMatch}:${updatedAt}`
}

function crossesOtherTables(expanded: StampExpansion, tableId: string) {
  for (const id of expanded.foreignTableIds) {
    if (id !== tableId) return true
  }
  return false
}

async function loadCatalogStamps(db: AppDatabase, expansions: StampExpansion[]) {
  const labelColumnIds = new Set<string>()
  const statusTableIds = new Set<string>()
  const tagTableIds = new Set<string>()
  let readsUsers = false
  for (const expanded of expansions) {
    for (const id of expanded.labelColumnIds) labelColumnIds.add(id)
    for (const id of expanded.statusTableIds) statusTableIds.add(id)
    for (const id of expanded.tagTableIds) tagTableIds.add(id)
    if (expanded.userColumnIds.size > 0) readsUsers = true
  }
  const labelStamps = new Map<string, string>()
  if (labelColumnIds.size > 0) {
    const options = await db
      .select({ columnId: columnOptions.columnId, id: columnOptions.id, label: columnOptions.label })
      .from(columnOptions)
      .where(inArray(columnOptions.columnId, [...labelColumnIds]))
    const grouped = new Map<string, string[]>()
    for (const option of options) {
      const list = grouped.get(option.columnId) ?? []
      list.push(`${option.id}:${option.label}`)
      grouped.set(option.columnId, list)
    }
    for (const columnId of labelColumnIds) {
      labelStamps.set(columnId, (grouped.get(columnId) ?? []).sort().join(','))
    }
  }
  const statusStamps = new Map<string, string>()
  if (statusTableIds.size > 0) {
    const statuses = await db
      .select({ tableId: tableStatuses.tableId, id: tableStatuses.id, name: tableStatuses.name })
      .from(tableStatuses)
      .where(inArray(tableStatuses.tableId, [...statusTableIds]))
    const grouped = new Map<string, string[]>()
    for (const status of statuses) {
      const list = grouped.get(status.tableId) ?? []
      list.push(`${status.id}:${status.name}`)
      grouped.set(status.tableId, list)
    }
    for (const tableId of statusTableIds) statusStamps.set(tableId, (grouped.get(tableId) ?? []).sort().join(','))
  }
  const tagStamps = new Map<string, string>()
  if (tagTableIds.size > 0) {
    const tags = await db
      .select({ tableId: tableTags.tableId, id: tableTags.id, name: tableTags.name })
      .from(tableTags)
      .where(inArray(tableTags.tableId, [...tagTableIds]))
    const grouped = new Map<string, string[]>()
    for (const tag of tags) {
      const list = grouped.get(tag.tableId) ?? []
      list.push(`${tag.id}:${tag.name}`)
      grouped.set(tag.tableId, list)
    }
    for (const tableId of tagTableIds) tagStamps.set(tableId, (grouped.get(tableId) ?? []).sort().join(','))
  }
  let userStamp = ''
  if (readsUsers) {
    const people = await db.select({ id: users.id, username: users.username }).from(users)
    userStamp = people
      .map((person) => `${person.id}:${person.username}`)
      .sort()
      .join(',')
  }
  return { labelStamps, statusStamps, tagStamps, userStamp }
}

function formulaCellKey(rowId: string, columnId: string | null) {
  return `${rowId}:${columnId ?? ''}`
}

async function buildStampContext(db: AppDatabase, entries: (typeof formulas.$inferSelect)[]) {
  const perEntry = new Map<string, StampExpansion>()
  const rowIds = new Set<string>()
  const tableIds = new Set<string>()
  for (const entry of entries) {
    const expanded = await expandStampDependencies(db, [{ ast: entry.ast as AstNode, rowId: entry.rowId }])
    perEntry.set(entry.id, expanded)
    for (const id of expanded.rowIds) rowIds.add(id)
    for (const id of expanded.tableIds) tableIds.add(id)
  }
  const rowVersions = new Map<string, number>()
  if (rowIds.size > 0) {
    const rows = await db
      .select({ id: tableRows.id, version: tableRows.version })
      .from(tableRows)
      .where(inArray(tableRows.id, [...rowIds]))
    for (const row of rows) rowVersions.set(row.id, row.version)
  }
  const tableStamps = new Map<string, string>()
  for (const tableId of tableIds) {
    tableStamps.set(tableId, await tableDependencyStamp(db, tableId))
  }
  const catalogs = await loadCatalogStamps(db, [...perEntry.values()])
  return { rowVersions, tableStamps, perEntry, ...catalogs, day: clockDay() }
}

export async function evaluateFormulasForRows(
  db: AppDatabase,
  subject: Subject,
  entries: (typeof formulas.$inferSelect)[],
  options: { stack?: Set<string>; budget?: FormulaBudget } = {},
): Promise<Map<string, FormulaValue>> {
  const values = new Map<string, FormulaValue>()
  if (entries.length === 0) return values

  const grants = await resolveGrants(db, subject)
  const crossPermissionHash = sha256(JSON.stringify(grants))
  // Row denies change what aggregates see, so such a subject must not share the grant-free cache entry.
  const hidesRows = deniedRowIds(grants).size > 0
  const permissionHashFor = (crossesTables: boolean) => (crossesTables || hidesRows ? crossPermissionHash : '')

  const formulaIds = [...new Set(entries.map((entry) => entry.id))]
  const pageRowIds = [...new Set(entries.map((entry) => entry.rowId))]
  const cachedRows =
    formulaIds.length > 0 && pageRowIds.length > 0
      ? await db
          .select()
          .from(formulaCache)
          .where(and(inArray(formulaCache.formulaId, formulaIds), inArray(formulaCache.rowId, pageRowIds)))
      : []
  const cacheByKey = new Map(cachedRows.map((row) => [`${row.formulaId}:${row.rowId}:${row.permissionHash}`, row]))
  const catalogColumns = await catalogColumnIds(db, entries)

  // A stored result is enough when the formula does not read the clock or a label that can be renamed.
  // Writers delete this cache before they recompute. TODAY, NOW, and user or choice labels keep the stamp.
  const verify: (typeof formulas.$inferSelect)[] = []
  for (const entry of entries) {
    if (!entry.columnId) continue
    const clock = entry.usesClock || astUsesClock(entry.ast as AstNode)
    const readsCatalog = collectRefs(entry.ast as AstNode).some((ref) => catalogColumns.has(ref.columnId))
    const permissionHash = permissionHashFor(entry.crossesTables || hidesRows)
    const cached = cacheByKey.get(`${entry.id}:${entry.rowId}:${permissionHash}`)
    if (cached && !clock && !readsCatalog) {
      values.set(formulaCellKey(entry.rowId, entry.columnId), cached.result as FormulaValue)
      continue
    }
    verify.push(entry)
  }
  if (verify.length === 0) return values

  const { rowVersions, tableStamps, perEntry, labelStamps, statusStamps, tagStamps, userStamp, day } = await buildStampContext(
    db,
    verify,
  )
  const stack = options.stack ?? new Set<string>()
  const nested = options.budget != null
  const sharedMap = new ValueMap(db, subject, stack, options.budget ?? freshBudget())
  const misses: {
    entry: (typeof formulas.$inferSelect)
    versionHash: string
    permissionHash: string
  }[] = []

  for (const entry of verify) {
    if (!entry.columnId) continue
    const key = formulaCellKey(entry.rowId, entry.columnId)
    const expanded = perEntry.get(entry.id) ?? emptyExpansion()
    if (expanded.rowIds.size === 0) expanded.rowIds.add(entry.rowId)
    const permissionHash = permissionHashFor(entry.crossesTables || crossesOtherTables(expanded, entry.tableId))
    const versionHash = composeVersionHash(
      expanded,
      rowVersions,
      tableStamps,
      labelStamps,
      statusStamps,
      tagStamps,
      userStamp,
      day,
      entry.updatedAt.toISOString(),
    )
    const cached = cacheByKey.get(`${entry.id}:${entry.rowId}:${permissionHash}`)
    if (cached && cached.versionHash === versionHash) {
      values.set(key, cached.result as FormulaValue)
      continue
    }
    misses.push({ entry, versionHash, permissionHash })
  }

  for (const miss of misses) {
    const { entry, versionHash, permissionHash } = miss
    if (!entry.columnId) continue
    const key = formulaCellKey(entry.rowId, entry.columnId)
    if (stack.has(entry.id)) {
      values.set(key, { error: '#CYCLE' })
      continue
    }
    stack.add(entry.id)
    if (!nested) {
      sharedMap.budget.steps = 0
      sharedMap.budget.depth = 0
    }
    try {
      const chain = await sharedMap.chainDepth(entry.columnId, entry.rowId)
      const resolved =
        sharedMap.budget.depth + chain > LIMITS.maxDependencyDepth
          ? { error: '#LIM' as const }
          : await evaluateAst(db, subject, entry.ast as AstNode, entry.rowId, stack, sharedMap)
      await db
        .insert(formulaCache)
        .values({
          formulaId: entry.id,
          rowId: entry.rowId,
          permissionHash,
          versionHash,
          result: resolved as never,
        })
        .onConflictDoUpdate({
          target: [formulaCache.formulaId, formulaCache.rowId, formulaCache.permissionHash],
          set: { versionHash, result: resolved as never },
        })
      values.set(key, resolved)
    } finally {
      stack.delete(entry.id)
    }
  }

  return values
}

function stampTime(value: Date | string | null | undefined) {
  if (!value) return ''
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return String(value)
  return date.toISOString()
}

export async function evaluateStored(
  db: AppDatabase,
  subject: Subject,
  formulaId: string,
  rowId: string,
  stack = new Set<string>(),
  budget = freshBudget(),
) {
  if (stack.has(formulaId)) return { error: '#CYCLE' as const }
  const [formula] = await db.select().from(formulas).where(eq(formulas.id, formulaId)).limit(1)
  if (!formula) throw badRequest('Unknown formula')
  const results = await evaluateFormulasForRows(db, subject, [formula], { stack, budget })
  if (!formula.columnId) return { error: '#N/A' as const }
  return results.get(formulaCellKey(formula.rowId, formula.columnId)) ?? { error: '#N/A' as const }
}

export async function previewFormula(db: AppDatabase, subject: Subject, tableId: string, expression: string, rowId?: string) {
  const { canonical, ast } = await compileFormula(db, subject, tableId, expression)
  const value = await evaluateAst(db, subject, ast, rowId ?? '')
  return { canonical, value }
}

export async function formulaDependenciesFor(db: AppDatabase, subject: Subject, formulaId: string) {
  const [formula] = await db.select().from(formulas).where(eq(formulas.id, formulaId)).limit(1)
  if (!formula) throw badRequest('Unknown formula')
  await requireTable(db, subject, formula.tableId, 'view')
  const deps = await db.select().from(formulaDependencies).where(eq(formulaDependencies.formulaId, formulaId))
  return deps.map((dep) => ({ tableId: dep.tableId, columnId: dep.columnId, rowId: dep.rowId }))
}

export async function valueForHiddenRef(db: AppDatabase, subject: Subject, ref: RefNode, rowId: string): Promise<FormulaValue> {
  const map = new ValueMap(db, subject, new Set())
  const column = await map.column(ref.columnId)
  if (!column) return { error: '#REF' }
  return map.cell(column, ref.rowId ?? rowId)
}

export type FormulaTouch = { tableId: string; columnId: string; rowId: string }

export type FormulaQueryScope = { hidesRows: boolean; permissionHash: string }

const inlineFormulaLimit = 200

export async function formulaQueryScope(db: AppDatabase, subject: Subject): Promise<FormulaQueryScope> {
  const grants = await resolveGrants(db, subject)
  return {
    hidesRows: deniedRowIds(grants).size > 0,
    permissionHash: sha256(JSON.stringify(grants)),
  }
}

/** Loads stored results for these columns, computing any that are missing, so a filter sees every row. */
export async function ensureFormulaCache(db: AppDatabase, subject: Subject, tableId: string, columnIds: string[]) {
  const ids = [...new Set(columnIds)]
  if (ids.length === 0) return
  const stored = await db
    .select()
    .from(formulas)
    .where(and(eq(formulas.tableId, tableId), inArray(formulas.columnId, ids)))
  await evaluateFormulasForRows(db, subject, stored)
}

/**
 * Recomputes formulas that read the changed cells and stores one result per viewer hash.
 * A cascade past the inline limit only drops the cache: the next read still calculates a miss.
 */
export async function refreshDependentFormulas(
  db: AppDatabase,
  subject: Subject,
  changes: FormulaTouch[],
  wholeTableIds: string[] = [],
  options: { publish?: boolean } = {},
) {
  const pending = changes.filter((change) => change.columnId && change.rowId)
  const whole = new Set(wholeTableIds)
  const seen = new Set<string>()
  const affected: (typeof formulas.$inferSelect)[] = []
  let depth = 0
  while ((pending.length > 0 || whole.size > 0) && depth < LIMITS.maxDependencyDepth) {
    depth += 1
    const batch = pending.splice(0, pending.length)
    const tables = [...whole]
    whole.clear()
    const columnIds = [...new Set(batch.map((change) => change.columnId))]
    const matchers = []
    if (columnIds.length > 0) matchers.push(inArray(formulaDependencies.columnId, columnIds))
    if (tables.length > 0) matchers.push(and(inArray(formulaDependencies.tableId, tables), isNull(formulaDependencies.rowId)))
    if (matchers.length === 0) break
    const candidates = await db
      .select({ formula: formulas })
      .from(formulaDependencies)
      .innerJoin(formulas, eq(formulas.id, formulaDependencies.formulaId))
      .where(matchers.length === 1 ? matchers[0] : or(...matchers))
    const wholeTables = new Set(tables)
    for (const candidate of candidates) {
      const formula = candidate.formula
      if (seen.has(formula.id)) continue
      if (!formulaReadsChange(formula, batch, wholeTables)) continue
      seen.add(formula.id)
      affected.push(formula)
      if (formula.columnId) {
        pending.push({ tableId: formula.tableId, columnId: formula.columnId, rowId: formula.rowId })
      }
    }
  }
  if (affected.length === 0) return
  const ids = affected.map((formula) => formula.id)
  await deleteFormulaCacheById(db, ids)
  if (affected.length <= inlineFormulaLimit) await evaluateFormulasForRows(db, subject, affected)
  if (options.publish === false) return
  const tableIds = [...new Set(affected.map((formula) => formula.tableId))]
  for (const tableId of tableIds) await publishTableSignal(db, subject.id, tableId, 'rows.changed')
}

async function expressionUsesClock(db: AppDatabase, ast: AstNode, refs: RefNode[]) {
  if (astUsesClock(ast)) return true
  const columnIds = [...new Set(refs.map((ref) => ref.columnId))]
  if (columnIds.length === 0) return false
  const [hit] = await db
    .select({ id: formulas.id })
    .from(formulas)
    .where(and(eq(formulas.usesClock, true), inArray(formulas.columnId, columnIds)))
    .limit(1)
  return Boolean(hit)
}

async function propagateClock(db: AppDatabase, columnIds: string[]) {
  const pending = [...new Set(columnIds)]
  const seen = new Set<string>()
  while (pending.length > 0) {
    const columnId = pending.shift()
    if (!columnId || seen.has(columnId)) continue
    seen.add(columnId)
    const dependents = await db
      .select({ id: formulas.id, columnId: formulas.columnId, usesClock: formulas.usesClock })
      .from(formulas)
      .innerJoin(formulaDependencies, eq(formulaDependencies.formulaId, formulas.id))
      .where(eq(formulaDependencies.columnId, columnId))
    const unmarked = dependents.filter((item) => !item.usesClock)
    if (unmarked.length === 0) continue
    await db
      .update(formulas)
      .set({ usesClock: true })
      .where(
        inArray(
          formulas.id,
          unmarked.map((item) => item.id),
        ),
      )
    for (const item of unmarked) {
      if (item.columnId) pending.push(item.columnId)
    }
  }
}

const catalogTypes = new Set(['user', 'select', 'radio', 'multi_select', 'status', 'tags'])

async function catalogColumnIds(db: AppDatabase, entries: (typeof formulas.$inferSelect)[]) {
  const referenced = new Set<string>()
  for (const entry of entries) {
    for (const ref of collectRefs(entry.ast as AstNode)) referenced.add(ref.columnId)
  }
  const found = new Set<string>()
  if (referenced.size === 0) return found
  const columns = await db
    .select({ id: tableColumns.id, type: tableColumns.type })
    .from(tableColumns)
    .where(inArray(tableColumns.id, [...referenced]))
  const formulaColumns: string[] = []
  for (const column of columns) {
    if (catalogTypes.has(column.type)) found.add(column.id)
    if (column.type === 'formula') formulaColumns.push(column.id)
  }
  if (formulaColumns.length === 0) return found
  const nested = await db
    .select({ columnId: formulas.columnId, ast: formulas.ast })
    .from(formulas)
    .where(inArray(formulas.columnId, formulaColumns))
  const nestedRefs = new Map<string, string[]>()
  const nestedIds = new Set<string>()
  for (const formula of nested) {
    if (!formula.columnId) continue
    const refs = collectRefs(formula.ast as AstNode).map((ref) => ref.columnId)
    nestedRefs.set(formula.columnId, refs)
    for (const id of refs) nestedIds.add(id)
  }
  if (nestedIds.size === 0) return found
  const nestedColumns = await db
    .select({ id: tableColumns.id, type: tableColumns.type })
    .from(tableColumns)
    .where(inArray(tableColumns.id, [...nestedIds]))
  const nestedCatalog = new Set(nestedColumns.filter((column) => catalogTypes.has(column.type)).map((column) => column.id))
  for (const [columnId, refs] of nestedRefs) {
    if (refs.some((id) => nestedCatalog.has(id))) found.add(columnId)
  }
  return found
}

function formulaReadsChange(
  formula: { rowId: string; ast: unknown },
  changes: FormulaTouch[],
  wholeTables: Set<string>,
) {
  const refs = collectRefs(formula.ast as AstNode)
  for (const ref of refs) {
    if (ref.tableId && !ref.rowId && wholeTables.has(ref.tableId)) return true
    for (const change of changes) {
      if (ref.columnId !== change.columnId) continue
      if (ref.rowId) {
        if (ref.rowId === change.rowId) return true
        continue
      }
      // A column ref with a table is every row of that column. A ref without a table is this formula's own row.
      if (ref.tableId || formula.rowId === change.rowId) return true
    }
  }
  return false
}
