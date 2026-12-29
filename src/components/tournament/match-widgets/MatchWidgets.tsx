'use client'
import { useEffect, useRef, useState } from 'react'
import Script from 'next/script'
import type { Match } from '@/types'
import './widgets.css'

const PROXY = '/api/widgets/football/'
const TIMEZONE = 'Asia/Jerusalem'

/**
 * סקריפט הווידג'טים מזהה רק אלמנט שנוסף לדף ישירות (לא בתוך עץ חדש),
 * ולכן מוסיפים אותו ידנית אחרי שהמיכל כבר קיים.
 */
function Widget({ options }: { options: Record<string, string> }) {
  const ref = useRef<HTMLDivElement>(null)
  const config = JSON.stringify(options)

  useEffect(() => {
    const el = document.createElement('api-sports-widget')
    Object.assign(el.dataset, JSON.parse(config))
    ref.current?.appendChild(el)
    return () => el.remove()
  }, [config])

  return <div ref={ref} />
}

/**
 * מציג את הווידג'ט רק אם יש לו נתונים — בלי נתונים הוא נתקע על גלגל טעינה.
 * path זהה לבקשה של הווידג'ט עצמו, ולכן הבדיקה לא צורכת קריאת API נוספת.
 */
function WidgetPanel({ title, path, options }: { title: string; path: string; options: Record<string, string> }) {
  const [availablePath, setAvailablePath] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    fetch(`${PROXY}${path}`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => { if (!cancelled && data?.response?.length > 0) setAvailablePath(path) })
      .catch(() => {})
    return () => { cancelled = true }
  }, [path])

  if (availablePath !== path) return null

  return (
    <section className="bg-card rounded-2xl border border-border overflow-hidden">
      <h3 className="px-4 py-3 border-b border-border text-sm font-bold text-foreground">{title}</h3>
      <Widget options={options} />
    </section>
  )
}

/** סטטיסטיקה, הרכבים ומפגשים קודמים — ווידג'טים של API-Sports דרך /api/widgets/football */
export function MatchWidgets({ match }: { match: Match }) {
  const [ready, setReady] = useState(false)

  if (!match.apiFixtureId) return null

  const isLive = match.status === 'live'
  const started = isLive || match.status === 'finished'
  const h2h = `${match.homeTeam.id}-${match.awayTeam.id}`

  return (
    <div className="mt-5 flex flex-col gap-5">
      {ready && (
        <>
          {/* הגדרות משותפות, חייבות להיות לפני שאר הווידג'טים */}
          <Widget
            options={{
              type: 'config',
              sport: 'football',
              key: 'server-side', // שדה חובה; המפתח האמיתי נוסף רק בשרת שלנו
              urlFootball: `${window.location.origin}${PROXY}`,
              customLang: '/widgets/he.json',
              theme: 'GuessWin',
              timezone: TIMEZONE,
              showLogos: 'true',
            }}
          />
          {started && (
            <WidgetPanel
              title="סטטיסטיקה והרכבים"
              path={`fixtures?id=${match.apiFixtureId}`}
              options={{
                type: 'game',
                gameId: String(match.apiFixtureId),
                gameTab: 'statistics',
                refresh: isLive ? '60' : 'false',
              }}
            />
          )}
          <WidgetPanel
            title="מפגשים קודמים"
            path={`fixtures/headtohead?h2h=${h2h}&timezone=${encodeURIComponent(TIMEZONE)}`}
            options={{ type: 'h2h', h2h }}
          />
        </>
      )}
      <Script
        type="module"
        crossOrigin="anonymous"
        src="https://widgets.api-sports.io/3.1.0/widgets.js"
        onReady={() => setReady(true)}
      />
    </div>
  )
}
