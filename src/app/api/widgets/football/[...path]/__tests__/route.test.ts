import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

let rows: { id: string }[] = []
let saved: Map<number, unknown>
let tableMissing = false
const eq = vi.fn()
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase-admin', () => ({
  supabaseAdmin: {
    from: (table: string) => {
      let wanted: number[] = []
      const error = table === 'fixture_stats' && tableMissing ? { message: 'no table' } : null
      const result = () => {
        if (error) return { data: null, error }
        if (table === 'matches') return { data: rows, error }
        return { data: wanted.filter(id => saved.has(id)).map(id => ({ api_fixture_id: id, data: saved.get(id) })), error }
      }
      const q = {
        select: () => q,
        eq: (col: string, v: unknown) => { eq(col, v); wanted = [v as number]; return q },
        in: async (_: string, ids: number[]) => { wanted = ids; return result() },
        limit: async () => result(),
        upsert: async (list: { api_fixture_id: number; data: unknown }[]) => {
          if (!error) list.forEach(r => saved.set(r.api_fixture_id, r.data))
          return { error }
        },
      }
      return q
    },
  },
}))

const call = async (path: string) => {
  const { GET } = await import('../route')
  const url = new URL(`http://localhost/api/widgets/football/${path}`)
  return GET(new NextRequest(url), {
    params: Promise.resolve({ path: url.pathname.split('/').slice(4) }),
  })
}
const upstream = (body: unknown) => {
  const mock = vi.fn(async () => ({ ok: true, json: async () => body }))
  vi.stubGlobal('fetch', mock)
  return mock
}
const fixture = (short: string, date = '2026-01-01', extra = {}) => ({ fixture: { date, status: { short } }, ...extra })

beforeEach(() => { vi.resetModules(); eq.mockClear(); rows = [{ id: 'm1' }]; saved = new Map(); tableMissing = false })

describe('widgets proxy', () => {
  it('calls the API once for many simultaneous and later visitors', async () => {
    const api = upstream({ errors: [], response: [fixture('FT')] })
    await Promise.all(Array.from({ length: 20 }, () => call('fixtures?id=7')))
    await call('fixtures?id=7')
    expect(api).toHaveBeenCalledTimes(1)
    expect(eq).toHaveBeenCalledWith('api_fixture_id', 7)
  })

  it('caches finished matches for a day and live ones for a minute', async () => {
    upstream({ errors: [], response: [fixture('FT')] })
    expect((await call('fixtures?id=1')).headers.get('cache-control')).toContain('s-maxage=86400')
    upstream({ errors: [], response: [fixture('2H')] })
    expect((await call('fixtures?id=2')).headers.get('cache-control')).toContain('s-maxage=60')
  })

  it('rejects matches we do not have and any other endpoint or parameter', async () => {
    const api = upstream({ errors: [], response: [] })
    for (const p of ['players?id=1', 'fixtures?date=2026-01-01', 'fixtures?id=1&id=2', 'fixtures?id=1&timezone=UTC', 'fixtures?id=x']) {
      expect((await call(p)).status).toBe(404)
    }
    rows = []
    expect((await call('fixtures?id=1')).status).toBe(404)
    expect(api).not.toHaveBeenCalled()
  })

  it('returns only the ten latest finished meetings', async () => {
    const past = Array.from({ length: 12 }, (_, i) => fixture('FT', `20${10 + i}-01-01`))
    upstream({ errors: [], response: [...past, fixture('NS', '2027-01-01')] })
    const { response } = await (await call('fixtures/headtohead?h2h=1-2&timezone=Asia/Jerusalem')).json()
    expect(response).toHaveLength(10)
    expect(response[0].fixture.date).toBe('2021-01-01')
    expect(eq).toHaveBeenCalledWith('home_team_id', '1')
    expect(eq).toHaveBeenCalledWith('away_team_id', '2')
  })

  it('turns the player accurate-pass count into a percentage', async () => {
    upstream({ errors: [], response: [fixture('FT', '2026-01-01', { passes: { total: 28, key: null, accuracy: '23' } })] })
    const { response } = await (await call('fixtures?id=7')).json()
    expect(response[0].passes.accuracy).toBe('82')
  })

  const full = (id: number, date: string, short = 'FT') => ({ fixture: { id, date, status: { short } }, statistics: [{}] })
  const blocked = { errors: { plan: 'Free plans do not have access to this season' }, response: [] }

  it('keeps a finished match available after the subscription ends', async () => {
    upstream({ errors: [], response: [full(7, '2026-01-01')] })
    await call('fixtures?id=7')
    vi.resetModules() // שרת חדש, בלי cache בזיכרון
    const api = upstream(blocked)
    const { response } = await (await call('fixtures?id=7')).json()
    expect(response[0].fixture.id).toBe(7)
    expect(api).not.toHaveBeenCalled()
  })

  it('does not save live or just-finished matches', async () => {
    upstream({ errors: [], response: [full(1, '2026-01-01', '2H')] })
    await call('fixtures?id=1')
    upstream({ errors: [], response: [full(2, new Date(Date.now() - 2 * 3600_000).toISOString())] })
    expect((await call('fixtures?id=2')).headers.get('cache-control')).toContain('s-maxage=3600')
    expect(saved.size).toBe(0)
  })

  it('still works before the table exists', async () => {
    tableMissing = true
    vi.spyOn(console, 'error').mockImplementation(() => {})
    upstream({ errors: [], response: [full(7, '2026-01-01')] })
    expect((await (await call('fixtures?id=7')).json()).response).toHaveLength(1)
  })

  it('cron saves only the missing matches, in one API request', async () => {
    saved.set(1, full(1, '2026-01-01'))
    const api = upstream({ errors: [], response: [full(2, '2026-01-01'), full(3, '2026-01-01')] })
    const { saveMissingFixtures } = await import('@/lib/fixture-stats')
    expect(await saveMissingFixtures([1, 2, 3])).toBe(2)
    expect(api).toHaveBeenCalledTimes(1)
    expect(String((api.mock.calls as unknown[][])[0][0])).toContain('ids=2-3')
  })
})
