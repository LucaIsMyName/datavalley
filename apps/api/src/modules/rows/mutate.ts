import { eq } from 'drizzle-orm'
import type { AppDatabase } from '../../database/client.js'
import { tableRows } from '../../database/schema.js'
import { advanceRowVersion } from './versions.js'

type RowRecord = typeof tableRows.$inferSelect

export type RowMutation =
  | { status: 'saved'; version: number; writtenKeys: string[] }
  | { status: 'conflict'; row: RowRecord }
  | { status: 'missing' }

/**
 * Bumps the row version, then applies cell writes, in one transaction.
 *
 * Formula cache hits are keyed by `table_rows.version`. The version has to move
 * in the same commit as the cells, or a reader can keep a stored result for the previous values.
 * `apply` runs only after the version is saved. A throw rolls both back.
 *
 * A row inserted in the surrounding transaction already has the version its first cells belong to.
 * Pass `bumpVersion: false` so those cells keep that version instead of looking like a later edit.
 */
export async function mutateRowCells(
  db: AppDatabase,
  input: {
    rowId: string
    expected: number | null
    keys: string[]
    fields?: Partial<Pick<RowRecord, 'color' | 'notes'>>
    bumpVersion?: boolean
    apply: (tx: AppDatabase) => Promise<void>
  },
): Promise<RowMutation> {
  const bumpVersion = input.bumpVersion !== false
  return db.transaction(async (tx) => {
    if (!bumpVersion) {
      await input.apply(tx)
      const [row] = await tx.select().from(tableRows).where(eq(tableRows.id, input.rowId)).limit(1)
      if (!row) return { status: 'missing' }
      return { status: 'saved', version: row.version, writtenKeys: input.keys }
    }
    const advanced = await advanceRowVersion(tx, input.rowId, input.expected, input.keys, input.fields ?? {})
    if (advanced.status !== 'saved') return advanced
    await input.apply(tx)
    return { status: 'saved', version: advanced.row.version, writtenKeys: input.keys }
  })
}
