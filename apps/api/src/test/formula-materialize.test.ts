import { eq } from 'drizzle-orm'
import { describe, expect, it } from 'vitest'
import { formulas } from '../database/schema.js'
import { ApiSession, createHarness, createUser, login } from './harness.js'

const password = 'correct horse battery'

describe('stored formula results', () => {
  it('filters, sorts, and runs an automation from the stored formula value', async () => {
    const harness = await createHarness()
    await createUser(harness.db, harness.env, harness.organizationId, {
      username: 'ada',
      email: 'ada@example.com',
      password,
      role: 'admin',
    })
    const session = await new ApiSession(harness.app).prepare()
    expect((await login(session, 'ada', password)).statusCode).toBe(200)

    const projectId = (await session.inject({ method: 'POST', url: '/api/v1/projects', payload: { name: 'Quotes' } })).json().project.id as string
    const tableId = (await session.inject({ method: 'POST', url: `/api/v1/projects/${projectId}/tables`, payload: { name: 'Lines' } })).json().table.id as string
    const amountId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Amount', type: 'number' } })).json().column.id as string
    const totalId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Total', type: 'formula' } })).json().column.id as string
    const noteId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Note', type: 'text' } })).json().column.id as string

    const small = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/rows`, payload: { cells: { [amountId]: 3 } } })).json().row.id as string
    const large = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/rows`, payload: { cells: { [amountId]: 10 } } })).json().row.id as string
    expect((await session.inject({ method: 'POST', url: `/api/v1/columns/${totalId}/formula`, payload: { expression: '[Amount] * 2' } })).statusCode).toBe(200)

    const flow = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01',
      name: 'Note a total',
      enabled: true,
      nodes: [
        { id: 'start', type: 'trigger', tableId, event: 'column_changed', columnId: amountId, position: { x: 0, y: 0 } },
        { id: 'filled', type: 'condition', columnId: totalId, op: 'not_empty', value: null, position: { x: 0, y: 160 } },
        {
          id: 'mark',
          type: 'action',
          action: 'update_source',
          tableId,
          linkColumnId: null,
          fields: [{ columnId: noteId, value: { kind: 'literal', value: 'seen' } }],
          position: { x: 0, y: 320 },
        },
      ],
      edges: [
        { id: 'to-filled', source: 'start', target: 'filled', when: null },
        { id: 'to-mark', source: 'filled', target: 'mark', when: 'yes' },
      ],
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

    const listed = await session.inject({ method: 'GET', url: `/api/v1/tables/${tableId}/rows` })
    const totals = new Map(
      (listed.json().rows as { id: string; cells: Record<string, unknown> }[]).map((row) => [row.id, row.cells[totalId]]),
    )
    expect(totals.get(small)).toBe(6)
    expect(totals.get(large)).toBe(20)

    const filtered = await session.inject({
      method: 'GET',
      url: `/api/v1/tables/${tableId}/rows?filter=${encodeURIComponent(JSON.stringify({ op: 'eq', columnId: totalId, value: 20 }))}`,
    })
    expect(filtered.statusCode).toBe(200)
    const filteredRows = filtered.json().rows as { id: string }[]
    expect(filteredRows.map((row) => row.id)).toEqual([large])

    const sorted = await session.inject({
      method: 'GET',
      url: `/api/v1/tables/${tableId}/rows?sort=${totalId}&direction=desc`,
    })
    expect((sorted.json().rows as { id: string }[]).map((row) => row.id)[0]).toBe(large)

    const current = (listed.json().rows as { id: string; version: number }[]).find((row) => row.id === large)
    const patched = await session.inject({
      method: 'PATCH',
      url: `/api/v1/rows/${large}`,
      payload: { version: current?.version, cells: { [amountId]: 5 } },
    })
    expect(patched.statusCode).toBe(200)
    expect(patched.json().row.cells[totalId]).toBe(10)
    expect(patched.json().row.cells[noteId]).toBe('seen')

    const again = await session.inject({
      method: 'GET',
      url: `/api/v1/tables/${tableId}/rows?filter=${encodeURIComponent(JSON.stringify({ op: 'eq', columnId: totalId, value: 20 }))}`,
    })
    expect(again.json().rows).toEqual([])

    const clockId = (await session.inject({ method: 'POST', url: `/api/v1/tables/${tableId}/columns`, payload: { name: 'Today', type: 'formula' } })).json().column.id as string
    expect((await session.inject({ method: 'POST', url: `/api/v1/columns/${clockId}/formula`, payload: { expression: 'TODAY()' } })).statusCode).toBe(200)
    const clock = await harness.db.select({ usesClock: formulas.usesClock }).from(formulas).where(eq(formulas.columnId, clockId))
    expect(clock.length).toBeGreaterThan(0)
    expect(clock.every((item) => item.usesClock)).toBe(true)

    await harness.close()
  })
})