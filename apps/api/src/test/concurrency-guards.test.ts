import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { auditLogs, permissionGrants, relationRecords } from '../database/schema.js'
import { ApiSession, createHarness, createUser, login, userByName, type Harness } from './harness.js'

const password = 'correct horse battery'

describe('permission and concurrency guards', () => {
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
    await harness?.close()
  })

  it('merges stale edits to different cells of a row and rejects a stale edit to the same cell', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Merge' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Rows' } })).json().table.id as string
    const nameId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Name', type: 'text' } })).json().column.id as string
    const cityId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'City', type: 'text' } })).json().column.id as string
    const created = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/rows`, payload: { cells: { [nameId]: 'Ada' } } })).json().row
    const base = created.version as number

    const first = await session.inject({ method: 'PATCH', url: `/api/v1/rows/${created.id}`, payload: { version: base, cells: { [nameId]: 'Ada L.' } } })
    expect(first.statusCode).toBe(200)
    const second = await session.inject({ method: 'PATCH', url: `/api/v1/rows/${created.id}`, payload: { version: base, cells: { [cityId]: 'London' } } })
    expect(second.statusCode).toBe(200)
    expect(second.json().row.cells).toMatchObject({ [nameId]: 'Ada L.', [cityId]: 'London' })
    expect(second.json().row.version).toBe(base + 2)

    const notes = await session.inject({ method: 'PATCH', url: `/api/v1/rows/${created.id}`, payload: { version: base, notes: 'Met at the fair' } })
    expect(notes.statusCode).toBe(200)

    const stale = await session.inject({ method: 'PATCH', url: `/api/v1/rows/${created.id}`, payload: { version: base, cells: { [nameId]: 'Overwrite' } } })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.details.row.cells[nameId]).toBe('Ada L.')
    const staleNotes = await session.inject({ method: 'PATCH', url: `/api/v1/rows/${created.id}`, payload: { version: base + 1, notes: 'Lost' } })
    expect(staleNotes.statusCode).toBe(409)
  })

  it('rejects fill-down when the column cannot be edited and when a row version is stale', async () => {
    const project = await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Fill' } })
    const projectId = project.json().project.id as string
    const table = await session.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/tables`,
      payload: { name: 'Rows' },
    })
    const tableId = table.json().table.id as string
    const column = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/columns`,
      payload: { name: 'Name', type: 'text' },
    })
    const columnId = column.json().column.id as string
    const source = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows`,
      payload: { cells: { [columnId]: 'Source' } },
    })
    const keep = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows`,
      payload: { cells: { [columnId]: 'Keep' } },
    })
    const changed = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows`,
      payload: { cells: { [columnId]: 'Old' } },
    })
    const sourceId = source.json().row.id as string
    const keepId = keep.json().row.id as string
    const changedId = changed.json().row.id as string
    const bumped = await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${changedId}`,
      payload: { version: changed.json().row.version, cells: { [columnId]: 'New' } },
    })
    expect(bumped.statusCode).toBe(200)

    await session.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/members`,
      payload: { username: 'bea', preset: 'sales' },
    })
    const bea = await userByName(harness.db, 'bea')
    await harness.db.insert(permissionGrants).values({
      subjectType: 'user',
      subjectId: bea.id,
      resourceType: 'column',
      resourceId: columnId,
      action: 'edit',
      effect: 'deny',
    })
    const sales = await new ApiSession(harness.app).prepare()
    expect((await login(sales, 'bea', password)).statusCode).toBe(200)
    const denied = await sales.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/fill`,
      payload: {
        columnId,
        rowIds: [sourceId, keepId],
        versions: { [keepId]: keep.json().row.version },
      },
    })
    expect(denied.statusCode).toBe(404)
    const afterDeny = await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })
    const keepRow = afterDeny.json().rows.find((row: { id: string }) => row.id === keepId)
    expect(keepRow.cells[columnId]).toBe('Keep')

    const stale = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/fill`,
      payload: {
        columnId,
        rowIds: [sourceId, keepId, changedId],
        versions: { [keepId]: keep.json().row.version, [changedId]: changed.json().row.version },
      },
    })
    expect(stale.statusCode).toBe(409)
    expect(stale.json().error.code).toBe('version_conflict')
    const afterConflict = await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })
    const rows = afterConflict.json().rows as { id: string; cells: Record<string, string> }[]
    expect(rows.find((row) => row.id === keepId)?.cells[columnId]).toBe('Keep')
    expect(rows.find((row) => row.id === changedId)?.cells[columnId]).toBe('New')
  })

  it('omits a column the caller cannot view', async () => {
    const project = await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Hidden column' } })
    expect(project.statusCode, JSON.stringify(project.json())).toBe(200)
    const projectId = project.json().project.id as string
    const table = await session.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/tables`,
      payload: { name: 'Sheet' },
    })
    expect(table.statusCode, JSON.stringify(table.json())).toBe(200)
    const tableId = table.json().table.id as string
    const name = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/columns`,
      payload: { name: 'Name', type: 'text' },
    })
    const secret = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/columns`,
      payload: { name: 'Secret', type: 'text' },
    })
    const secretId = secret.json().column.id as string
    await session.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/members`,
      payload: { username: 'bea', preset: 'view' },
    })
    const bea = await userByName(harness.db, 'bea')
    await harness.db.insert(permissionGrants).values({
      subjectType: 'user',
      subjectId: bea.id,
      resourceType: 'column',
      resourceId: secretId,
      action: 'view',
      effect: 'deny',
    })
    const reader = await new ApiSession(harness.app).prepare()
    expect((await login(reader, 'bea', password)).statusCode).toBe(200)
    const hidden = await reader.inject({ method: 'GET', url: `/api/v1/tables/${tableId}` })
    expect(hidden.statusCode).toBe(200)
    const ids = hidden.json().table.columns.map((column: { id: string }) => column.id)
    expect(ids).toContain(name.json().column.id)
    expect(ids).not.toContain(secretId)
    const owner = await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}` })
    expect(owner.json().table.columns.map((column: { id: string }) => column.id)).toContain(secretId)
  })

  it('rejects a relation link whose rows are not in the relation tables', async () => {
    const project = await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Links' } })
    expect(project.statusCode, JSON.stringify(project.json())).toBe(200)
    const projectId = project.json().project.id as string
    const people = await session.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/tables`,
      payload: { name: 'Sheet' },
    })
    expect(people.statusCode, JSON.stringify(people.json())).toBe(200)
    const companies = await session.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/tables`,
      payload: { name: 'Accounts' },
    })
    const other = await session.inject({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/tables`,
      payload: { name: 'Extra' },
    })
    const peopleId = people.json().table.id as string
    const companiesId = companies.json().table.id as string
    const otherId = other.json().table.id as string
    const relation = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${peopleId}/relations`,
      payload: { toTableId: companiesId, cardinality: 'many_to_one', name: 'Company' },
    })
    expect(relation.statusCode).toBe(200)
    const relationId = relation.json().relation.id as string
    const person = await session.inject({ method: 'POST', url: `/api/v1/tables/${peopleId}/rows`, payload: {} })
    const company = await session.inject({ method: 'POST', url: `/api/v1/tables/${companiesId}/rows`, payload: {} })
    const stranger = await session.inject({ method: 'POST', url: `/api/v1/tables/${otherId}/rows`, payload: {} })
    const personId = person.json().row.id as string
    const companyId = company.json().row.id as string
    const strangerId = stranger.json().row.id as string
    const wrongTarget = await session.inject({
      method: 'POST',
      url: `/api/v1/relations/${relationId}/records`,
      payload: { fromRowId: personId, toRowId: strangerId },
    })
    expect(wrongTarget.statusCode).toBe(404)
    const wrongSource = await session.inject({
      method: 'POST',
      url: `/api/v1/relations/${relationId}/records`,
      payload: { fromRowId: strangerId, toRowId: companyId },
    })
    expect(wrongSource.statusCode).toBe(404)
    const links = await harness.db.select().from(relationRecords).where(eq(relationRecords.relationId, relationId))
    expect(links).toEqual([])
    const linked = await session.inject({
      method: 'POST',
      url: `/api/v1/relations/${relationId}/records`,
      payload: { fromRowId: personId, toRowId: companyId },
    })
    expect(linked.statusCode).toBe(200)
  })

  it('rejects a new row and a CSV import that write a column the caller cannot edit', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Create deny' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Rows' } })).json().table.id as string
    const nameId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Name', type: 'text' } })).json().column.id as string
    const secretId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Secret', type: 'text' } })).json().column.id as string
    await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/members`, payload: { username: 'bea', preset: 'sales' } })
    const bea = await userByName(harness.db, 'bea')
    await harness.db.insert(permissionGrants).values({
      subjectType: 'user',
      subjectId: bea.id,
      resourceType: 'column',
      resourceId: secretId,
      action: 'edit',
      effect: 'deny',
    })
    const sales = await new ApiSession(harness.app).prepare()
    expect((await login(sales, 'bea', password)).statusCode).toBe(200)

    const created = await sales.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows`,
      payload: { cells: { [nameId]: 'Visible', [secretId]: 'Hidden' } },
    })
    expect(created.statusCode).toBe(404)
    const boundary = 'datavalley-boundary'
    const imported = await sales.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/import`,
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="rows.csv"\r\nContent-Type: text/csv\r\n\r\nName,Secret\r\nVisible,Hidden\r\n--${boundary}--\r\n`,
    })
    expect(imported.statusCode).toBe(404)
    const rows = (await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })).json().rows as { cells: Record<string, string | null> }[]
    expect(rows).toEqual([])
  })

  it('copies only columns the caller can view and edit, and notes only from a row they can view', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Duplicate deny' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Rows' } })).json().table.id as string
    const nameId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Name', type: 'text' } })).json().column.id as string
    const secretId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Secret', type: 'text' } })).json().column.id as string
    const created = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows`,
      payload: { cells: { [nameId]: 'Ada', [secretId]: 'Hidden value' } },
    })
    const sourceId = created.json().row.id as string
    const noted = await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${sourceId}`,
      payload: { version: created.json().row.version, notes: 'Seen on the record' },
    })
    expect(noted.statusCode).toBe(200)
    const hidden = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows`,
      payload: { cells: { [nameId]: 'Secret row' } },
    })
    const hiddenId = hidden.json().row.id as string
    await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${hiddenId}`,
      payload: { version: hidden.json().row.version, notes: 'Must not be copied' },
    })
    await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/members`, payload: { username: 'bea', preset: 'sales' } })
    const bea = await userByName(harness.db, 'bea')
    await harness.db.insert(permissionGrants).values([
      {
        subjectType: 'user',
        subjectId: bea.id,
        resourceType: 'column',
        resourceId: secretId,
        action: 'view',
        effect: 'deny',
      },
      {
        subjectType: 'user',
        subjectId: bea.id,
        resourceType: 'row',
        resourceId: hiddenId,
        action: 'view',
        effect: 'deny',
      },
    ])
    const sales = await new ApiSession(harness.app).prepare()
    expect((await login(sales, 'bea', password)).statusCode).toBe(200)
    const blocked = await sales.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows/duplicate`,
      payload: { rowIds: [hiddenId] },
    })
    expect(blocked.statusCode).toBe(404)
    const copied = await sales.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows/duplicate`,
      payload: { rowIds: [sourceId] },
    })
    expect(copied.statusCode).toBe(200)
    expect(copied.json().notes[sourceId]).toBe('Seen on the record')
    const copyId = (copied.json().rowIds as string[])[0]
    const rows = (await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })).json().rows as {
      id: string
      cells: Record<string, string | null>
    }[]
    expect(rows.map((row) => row.id)).toHaveLength(3)
    const copy = rows.find((row) => row.id === copyId)
    expect(copy?.cells[nameId]).toBe('Ada')
    expect(copy?.cells[secretId] ?? null).toBeNull()
    const record = await session.inject({ method: 'GET', url: `/api/v1/rows/${copyId}/record` })
    expect(record.json().row.notes).toBe('Seen on the record')
    const leaked = rows.find((row) => row.cells[nameId] === 'Secret row' && row.id !== hiddenId)
    expect(leaked).toBeUndefined()
  })

  it('rejects a relation to a row the caller cannot view and omits that title', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Relation deny' } })).json().project.id as string
    const companiesId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Companies' } })).json().table.id as string
    const nameId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${companiesId}/columns`, payload: { name: 'Name', type: 'text' } })).json().column.id as string
    const company = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${companiesId}/rows`,
      payload: { cells: { [nameId]: 'Northwind' } },
    })
    const companyId = company.json().row.id as string
    const dealsId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Deals' } })).json().table.id as string
    const relation = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${dealsId}/relations`,
      payload: { toTableId: companiesId, cardinality: 'many_to_one', name: 'Company' },
    })
    expect(relation.statusCode).toBe(200)
    const linkId = relation.json().relation.column.id as string
    const deal = await session.inject({ method: 'POST', url: `/api/v1/tables/${dealsId}/rows`, payload: {} })
    const dealId = deal.json().row.id as string
    await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/members`, payload: { username: 'bea', preset: 'sales' } })
    const bea = await userByName(harness.db, 'bea')
    await harness.db.insert(permissionGrants).values({
      subjectType: 'user',
      subjectId: bea.id,
      resourceType: 'row',
      resourceId: companyId,
      action: 'view',
      effect: 'deny',
    })
    const sales = await new ApiSession(harness.app).prepare()
    expect((await login(sales, 'bea', password)).statusCode).toBe(200)
    const denied = await sales.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${dealId}`,
      payload: { version: deal.json().row.version, cells: { [linkId]: companyId } },
    })
    expect(denied.statusCode).toBe(404)
    const links = await harness.db.select().from(relationRecords)
    expect(links.filter((link) => link.toRowId === companyId)).toEqual([])
    const linked = await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${dealId}`,
      payload: { version: deal.json().row.version, cells: { [linkId]: companyId } },
    })
    expect(linked.statusCode).toBe(200)
    const hidden = await sales.inject({ method: 'GET', url: `/api/v1/tables/${dealsId}/rows` })
    const salesRow = (hidden.json().rows as { id: string; relationLabels: Record<string, { title: string }> }[]).find((row) => row.id === dealId)
    expect(salesRow?.relationLabels[linkId]).toBeUndefined()
    const owner = await session.inject({ method: 'GET', url: `/api/v1/tables/${dealsId}/rows` })
    const ownerRow = (owner.json().rows as { id: string; relationLabels: Record<string, { title: string }> }[]).find((row) => row.id === dealId)
    expect(ownerRow?.relationLabels[linkId]?.title).toBe('Northwind')
  })

  it('lets an automation write a column the person who triggered it cannot edit', async () => {
    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Automation trust' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Rows' } })).json().table.id as string
    const nameId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Name', type: 'text' } })).json().column.id as string
    const secretId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Secret', type: 'text' } })).json().column.id as string
    const saved = await session.inject({
      method: 'PUT',
      url: `/api/v1/projects/${projectId}/automations`,
      payload: {
        rules: [],
        flows: [
          {
            id: '88888888-8888-4888-8888-888888888888',
            name: 'Fill secret',
            enabled: true,
            nodes: [
              { id: 'start', type: 'trigger', tableId, event: 'column_changed', columnId: nameId, position: { x: 0, y: 0 } },
              {
                id: 'write',
                type: 'action',
                action: 'update_source',
                tableId,
                linkColumnId: null,
                fields: [{ columnId: secretId, value: { kind: 'literal', value: 'set by automation' } }],
                position: { x: 80, y: 80 },
              },
            ],
            edges: [{ id: 'wire', source: 'start', target: 'write', when: null }],
          },
        ],
      },
    })
    expect(saved.statusCode).toBe(200)
    const created = await session.inject({
      method: 'POST',
      url: `/api/v1/tables/${tableId}/rows`,
      payload: { cells: { [nameId]: 'Ada' } },
    })
    const rowId = created.json().row.id as string
    await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/members`, payload: { username: 'bea', preset: 'sales' } })
    const bea = await userByName(harness.db, 'bea')
    await harness.db.insert(permissionGrants).values({
      subjectType: 'user',
      subjectId: bea.id,
      resourceType: 'column',
      resourceId: secretId,
      action: 'edit',
      effect: 'deny',
    })
    const sales = await new ApiSession(harness.app).prepare()
    expect((await login(sales, 'bea', password)).statusCode).toBe(200)
    const patched = await sales.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${rowId}`,
      payload: { version: created.json().row.version, cells: { [nameId]: 'Bea' } },
    })
    expect(patched.statusCode).toBe(200)
    const rows = (await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })).json().rows as { cells: Record<string, string> }[]
    expect(rows[0]?.cells[secretId]).toBe('set by automation')
    const direct = await sales.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${rowId}`,
      payload: { version: patched.json().row.version, cells: { [secretId]: 'typed by bea' } },
    })
    expect(direct.statusCode).toBe(404)
    const history = await session.inject({ method: 'GET', url: `/api/v1/rows/${rowId}/history` })
    const secretChange = (history.json().entries as { columnName: string; actorName: string | null; origin: string; after: string }[]).find(
      (entry) => entry.columnName === 'Secret',
    )
    expect(secretChange).toMatchObject({ origin: 'automation', actorName: null, after: 'set by automation' })
    const audits = await harness.db.select().from(auditLogs).where(eq(auditLogs.resourceId, rowId))
    expect(audits.some((entry) => entry.action === 'automation.write' && entry.actorType === 'automation' && entry.actorId === null)).toBe(true)
  })
})
