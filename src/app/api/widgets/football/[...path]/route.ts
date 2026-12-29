import { NextResponse, type NextRequest } from 'next/server'
import { isSettled, readSavedFixture, saveFixtures, type RawFixture } from '@/lib/fixture-stats'
import { supabaseAdmin } from '@/lib/supabase-admin'
import { translateTeam } from '@/lib/teams-he'

// מתווך בין הווידג'טים של API-Sports ל-API-Football: המפתח נשאר בשרת, ותשובה אחת
// נשמרת ומוגשת לכל המשתמשים. ה-cache המשותף הוא ה-CDN (s-maxage); הזיכרון המקומי
// רק מונע קריאות כפולות באותו instance. משחק סופי נשמר לצמיתות ב-fixture_stats.

const BASE_URL = 'https://v3.football.api-sports.io'

const TIMEZONE = 'Asia/Jerusalem'
const H2H_LIMIT = 10

/**
 * מאשר רק את הבקשות של דף המשחק, ורק למשחקים שקיימים אצלנו,
 * כדי שהנתיב הציבורי לא ישמש כגישה חופשית למכסה.
 */
async function isAllowed(path: string, params: URLSearchParams): Promise<boolean> {
  const tz = params.get('timezone')
  if (tz !== null && tz !== TIMEZONE) return false
  const names = [...params.keys()].filter(k => k !== 'timezone')
  if (names.length !== 1 || params.getAll('timezone').length > 1) return false

  let query = supabaseAdmin.from('matches').select('id')
  if (path === 'fixtures' && /^\d{1,9}$/.test(params.get('id') ?? '')) {
    query = query.eq('api_fixture_id', Number(params.get('id')))
  } else if (path === 'fixtures/headtohead' && /^\d{1,9}-\d{1,9}$/.test(params.get('h2h') ?? '')) {
    const [home, away] = params.get('h2h')!.split('-')
    query = query.eq('home_team_id', home).eq('away_team_id', away)
  } else {
    return false
  }
  const { data, error } = await query.limit(1)
  if (error) throw new Error(error.message)
  return (data?.length ?? 0) > 0
}

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const FINISHED = new Set(['FT', 'AET', 'PEN', 'AWD', 'WO', 'CANC', 'ABD'])

interface ApiBody {
  errors?: unknown[] | Record<string, string>
  response?: unknown[]
}

interface Entry { body: ApiBody; expires: number }

const cache = new Map<string, Entry>()
const inFlight = new Map<string, Promise<Entry>>()

function ttlFor(path: string, body: ApiBody): number {
  if (Object.keys(body.errors ?? {}).length > 0) return MINUTE
  if (path === 'fixtures/headtohead') return DAY
  const [match] = (body.response ?? []) as RawFixture[]
  if (!match || !FINISHED.has(match.fixture.status.short)) return MINUTE
  // בשעות הראשונות אחרי הסיום ה-API עוד מתקן נתונים
  return isSettled(match) ? DAY : HOUR
}

const LEAGUES_HE: Record<string, string> = { 'UEFA Champions League': 'ליגת האלופות' }
const COUNTRIES_HE: Record<string, string> = { World: 'בינלאומי' }
const ROUNDS_HE: Record<string, string> = {
  'Round of 16': 'שמינית גמר',
  'Quarter-finals': 'רבע גמר',
  'Semi-finals': 'חצי גמר',
  'Final': 'גמר',
}

/**
 * מתאים את התשובה לתצוגה: תרגום קבוצות, ליגות ושלבים (מזוהים לפי נתיב הלוגו),
 * ותיקון דיוק המסירות של שחקן: ה-API מחזיר מספר מסירות מדויקות, והווידג'ט מציג אותו כאחוז.
 */
function localize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(localize)
  if (!value || typeof value !== 'object') return value
  const obj: Record<string, unknown> = Object.fromEntries(
    Object.entries(value).map(([k, v]) => [k, localize(v)]),
  )

  const { name, logo } = obj
  if (typeof name === 'string' && typeof logo === 'string') {
    if (logo.includes('/teams/')) obj.name = translateTeam(name)
    if (logo.includes('/leagues/')) {
      obj.name = LEAGUES_HE[name] ?? name
      if (typeof obj.country === 'string') obj.country = COUNTRIES_HE[obj.country] ?? obj.country
      if (typeof obj.round === 'string') obj.round = ROUNDS_HE[obj.round] ?? obj.round
    }
  }

  if ('accuracy' in obj && 'key' in obj && typeof obj.total === 'number' && obj.total > 0) {
    obj.accuracy = String(Math.round((Number(obj.accuracy ?? 0) / obj.total) * 100))
  }
  return obj
}

/** מפגשים קודמים בלבד (בלי משחקים עתידיים), מהחדש לישן */
function recentMeetings(body: ApiBody): ApiBody {
  const meetings = (body.response ?? []) as { fixture: { date: string; status: { short: string } } }[]
  return {
    ...body,
    response: meetings
      .filter(m => FINISHED.has(m.fixture.status.short))
      .sort((a, b) => b.fixture.date.localeCompare(a.fixture.date))
      .slice(0, H2H_LIMIT),
  }
}

async function load(path: string, query: URLSearchParams, key: string): Promise<Entry> {
  if (path === 'fixtures') {
    const saved = await readSavedFixture(Number(query.get('id')))
    if (saved) {
      const entry = { body: localize({ errors: [], results: 1, response: [saved] }) as ApiBody, expires: Date.now() + DAY }
      cache.set(key, entry)
      return entry
    }
  }
  return fetchUpstream(path, key)
}

async function fetchUpstream(path: string, key: string): Promise<Entry> {
  const res = await fetch(`${BASE_URL}/${key}`, {
    headers: { 'x-apisports-key': process.env.API_FOOTBALL_KEY! },
    cache: 'no-store',
  })
  if (!res.ok) throw new Error(`API-Football ${res.status}`)
  const raw = await res.json() as ApiBody
  if (path === 'fixtures') await saveFixtures((raw.response ?? []) as RawFixture[])

  let body = localize(raw) as ApiBody
  if (path === 'fixtures/headtohead') body = recentMeetings(body)

  const errors = Object.values(body.errors ?? {})
  if (errors.length > 0) console.error(`[widgets] ${key}: ${errors.join(' | ')}`)

  const entry = { body, expires: Date.now() + ttlFor(path, body) }
  cache.set(key, entry)
  return entry
}

function respond({ body, expires }: Entry, source: string) {
  const seconds = Math.max(1, Math.round((expires - Date.now()) / 1000))
  return NextResponse.json(body, {
    headers: {
      'Cache-Control': `public, s-maxage=${seconds}, stale-while-revalidate=60`,
      'X-Widget-Cache': source,
    },
  })
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ path: string[] }> },
) {
  const path = (await params).path.join('/')
  const query = new URLSearchParams([...req.nextUrl.searchParams].sort(([a], [b]) => a.localeCompare(b)))
  const key = `${path}?${query}`

  const hit = cache.get(key)
  if (hit && hit.expires > Date.now()) return respond(hit, 'HIT')

  try {
    if (!(await isAllowed(path, query))) {
      return NextResponse.json({ error: 'Not found' }, { status: 404 })
    }
    // בקשות זהות שמגיעות יחד ממתינות לאותה קריאה ל-API
    let pending = inFlight.get(key)
    const source = pending ? 'SHARED' : 'MISS'
    if (!pending) {
      pending = load(path, query, key).finally(() => inFlight.delete(key))
      inFlight.set(key, pending)
    }
    return respond(await pending, source)
  } catch (err) {
    console.error('[widgets]', err)
    return NextResponse.json({ error: 'Upstream error' }, { status: 502 })
  }
}
