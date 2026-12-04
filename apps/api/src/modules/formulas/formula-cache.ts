import { eq, inArray, or } from 'drizzle-orm'
import type { AppDatabase } from '../../database/client.js'
import { formulaCache, formulaDependencies, formulas } from '../../database/schema.js'

async function deleteCachedResults(db: AppDatabase, formulaIds: string[]) {
  const ids = [...new Set(formulaIds)]
  for (let index = 0; index < ids.length; index += 500) {
    await db.delete(formulaCache).where(inArray(formulaCache.formulaId, ids.slice(index, index + 500)))
  }
}

/** Drops every viewer's stored result for formulas that read these columns. The next read computes a fresh value. */
export async function invalidateFormulaCacheForColumns(db: AppDatabase, columnIds: string[]) {
  const ids = [...new Set(columnIds)]
  if (ids.length === 0) return
  const rows = await db
    .select({ id: formulas.id })
    .from(formulas)
    .innerJoin(formulaDependencies, eq(formulaDependencies.formulaId, formulas.id))
    .where(inArray(formulaDependencies.columnId, ids))
  await deleteCachedResults(
    db,
    rows.map((row) => row.id),
  )
}

/** Drops stored results for formulas on this table and formulas that read it. */
export async function invalidateFormulaCacheForTable(db: AppDatabase, tableId: string) {
  const rows = await db
    .select({ id: formulas.id })
    .from(formulas)
    .innerJoin(formulaDependencies, eq(formulaDependencies.formulaId, formulas.id))
    .where(or(eq(formulaDependencies.tableId, tableId), eq(formulas.tableId, tableId)))
  await deleteCachedResults(
    db,
    rows.map((row) => row.id),
  )
}

export async function deleteFormulaCacheById(db: AppDatabase, formulaIds: string[]) {
  await deleteCachedResults(db, formulaIds)
}
