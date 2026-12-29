import 'server-only'
import { supabaseAdmin } from './supabase-admin'

// שמירה קבועה של נתוני משחקים שהסתיימו (טבלת fixture_stats), כדי שיישארו
// זמינים גם בלי מנוי API פעיל. נשמרת התשובה המקורית; תרגום ותיקונים נעשים בקריאה.

const COMPLETED = new Set(['FT', 'AET', 'PEN'])
const SETTLE_MS = 6 * 60 * 60 * 1000 // ה-API מתקן נתונים בשעות שאחרי המשחק
const API_BATCH = 20 // מקסימום מזהים בבקשה אחת

export interface RawFixture {
  fixture: { id: number; date: string; status: { short: string } }
  statistics?: unknown[]
}

export function isSettled(f: RawFixture, now = Date.now()): boolean {
  return COMPLETED.has(f.fixture.status.short)
    && now - new Date(f.fixture.date).getTime() > SETTLE_MS
}

export async function readSavedFixture(fixtureId: number): Promise<RawFixture | null> {
  const { data, error } = await supabaseAdmin
    .from('fixture_stats')
    .select('data')
    .eq('api_fixture_id', fixtureId)
    .limit(1)
  // תקלה בשמירה לא מונעת הצגה — ממשיכים ל-API
  if (error) console.error('[fixture-stats] read:', error.message)
  return (data?.[0]?.data as RawFixture | undefined) ?? null
}

/** שומר רק משחקים סופיים שיש להם סטטיסטיקה; מחזיר כמה נשמרו */
export async function saveFixtures(fixtures: RawFixture[]): Promise<number> {
  const rows = fixtures
    .filter(f => isSettled(f) && (f.statistics?.length ?? 0) > 0)
    .map(f => ({ api_fixture_id: f.fixture.id, data: f }))
  if (!rows.length) return 0

  const { error } = await supabaseAdmin
    .from('fixture_stats')
    .upsert(rows, { onConflict: 'api_fixture_id' })
  if (error) {
    console.error('[fixture-stats] save:', error.message)
    return 0
  }
  return rows.length
}

/** ל-cron: שומר משחקים שהסתיימו ועדיין לא נשמרו, גם אם אף אחד לא נכנס לדף שלהם */
export async function saveMissingFixtures(fixtureIds: number[]): Promise<number> {
  if (!fixtureIds.length) return 0
  const { data, error } = await supabaseAdmin
    .from('fixture_stats')
    .select('api_fixture_id')
    .in('api_fixture_id', fixtureIds)
  if (error) throw new Error(error.message)

  const saved = new Set((data ?? []).map(r => r.api_fixture_id as number))
  const missing = fixtureIds.filter(id => !saved.has(id))

  let count = 0
  for (let i = 0; i < missing.length; i += API_BATCH) {
    const res = await fetch(
      `https://v3.football.api-sports.io/fixtures?ids=${missing.slice(i, i + API_BATCH).join('-')}`,
      { headers: { 'x-apisports-key': process.env.API_FOOTBALL_KEY! }, cache: 'no-store' },
    )
    if (!res.ok) throw new Error(`API-Football ${res.status}`)
    const body = await res.json() as { errors?: Record<string, string> | string[]; response?: RawFixture[] }
    const errors = Object.values(body.errors ?? {})
    if (errors.length > 0) throw new Error(errors.join(' | '))
    count += await saveFixtures(body.response ?? [])
  }
  return count
}
