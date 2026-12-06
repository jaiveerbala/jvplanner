import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import { format, parseISO, addDays, subDays, differenceInCalendarDays, startOfWeek } from 'date-fns'
import { useAuth } from '../lib/AuthContext'
import { supabase } from '../lib/supabase'
import {
  ymd, settingsOf, planWeek, isLearningWeek, sessionFor, isTrainingDay, targetSets, targetLabel,
  estimateMinutes, minutesLabel, lastSetsFor, progressionHint, bedtimeTarget, mealsFor, currentMeal,
  nudges, weekDays, dayStatus, average, checkinSignals, isLowWeek,
} from '../lib/healthLogic'
import './health.css'

// ════════════════════════════════════════════════════════════════════════
// Data
// One plan row per user (health_plans), one row per day for training
// (health_workouts) and for food / sleep / skin (health_daily). Edits update
// the screen immediately and are saved in the background after a short pause,
// so typing reps doesn't send a request per keystroke.
// ════════════════════════════════════════════════════════════════════════
const SAVE_DELAY = 900
const HISTORY_DAYS = 120

function useHealth(userId) {
  const [planRow, setPlanRow] = useState(null)
  const [workouts, setWorkouts] = useState({}) // date -> row
  const [daily, setDaily] = useState({})       // date -> row
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const pending = useRef({})                    // key -> { table, row }
  const timer = useRef(null)

  const load = useCallback(async () => {
    if (!userId) return
    const since = ymd(subDays(new Date(), HISTORY_DAYS))
    try {
      const [p, w, d] = await Promise.all([
        supabase.from('health_plans').select('*').eq('user_id', userId).maybeSingle(),
        supabase.from('health_workouts').select('*').eq('user_id', userId).gte('date', since),
        supabase.from('health_daily').select('*').eq('user_id', userId).gte('date', since),
      ])
      for (const r of [p, w, d]) if (r.error) throw r.error
      setPlanRow(p.data)
      setWorkouts(Object.fromEntries((w.data || []).map(r => [r.date, r])))
      setDaily(Object.fromEntries((d.data || []).map(r => [r.date, r])))
      setError(null)
    } catch (err) {
      console.error('[data] health load failed:', err)
      setError(err.message || String(err))
    } finally {
      setLoading(false)
    }
  }, [userId])

  useEffect(() => { load() }, [load])

  const flush = useCallback(async () => {
    clearTimeout(timer.current)
    const batch = Object.values(pending.current)
    pending.current = {}
    for (const { table, row, conflict, update } of batch) {
      const { user_id, ...fields } = row
      const { error: err } = update
        ? await supabase.from(table).update(fields).eq('user_id', user_id)
        : await supabase.from(table).upsert(row, { onConflict: conflict })
      if (err) { console.error(`[data] ${table} save failed:`, err); setError(err.message) }
    }
  }, [])

  const queue = (key, table, row, conflict, update = false) => {
    const prev = pending.current[key]?.row || {}
    pending.current[key] = { table, conflict, update, row: { ...prev, ...row } }
    clearTimeout(timer.current)
    timer.current = setTimeout(flush, SAVE_DELAY)
  }

  // Save on tab hide / page leave so nothing typed is lost.
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flush() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [flush])

  const saveDaily = (date, patch) => {
    setDaily(prev => ({ ...prev, [date]: { ...(prev[date] || { date }), ...patch } }))
    queue(`d:${date}`, 'health_daily', { user_id: userId, date, ...patch, updated_at: new Date().toISOString() }, 'user_id,date')
  }

  const saveWorkout = (date, patch) => {
    setWorkouts(prev => ({ ...prev, [date]: { ...(prev[date] || { date, data: {} }), ...patch } }))
    queue(`w:${date}`, 'health_workouts', { user_id: userId, date, ...patch, updated_at: new Date().toISOString() }, 'user_id,date')
  }

  const saveState = (patch) => {
    const state = { ...(planRow?.state || {}), ...patch }
    setPlanRow(prev => ({ ...prev, state }))
    // An update, not an upsert: the row always exists here (it holds the plan).
    queue('plan-state', 'health_plans', { user_id: userId, state, updated_at: new Date().toISOString() }, null, true)
  }

  return { planRow, workouts, daily, loading, error, saveDaily, saveWorkout, saveState, flush }
}

// Re-render on the minute so time-of-day advice stays current.
function useNow(ms = 30000) {
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), ms)
    return () => clearInterval(t)
  }, [ms])
  return now
}

// Beep + vibrate for timers. The AudioContext is created on the first tap.
let audioCtx = null
function primeAudio() {
  try { if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)() } catch { /* no audio */ }
}
function beep(times = 1) {
  try {
    navigator.vibrate?.(times > 1 ? [200, 100, 200] : 200)
    if (!audioCtx) return
    for (let i = 0; i < times; i++) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain()
      o.frequency.value = 880
      g.gain.value = 0.15
      o.connect(g).connect(audioCtx.destination)
      const t0 = audioCtx.currentTime + i * 0.3
      o.start(t0); o.stop(t0 + 0.18)
    }
  } catch { /* ignore */ }
}

// Keep the phone screen on while a workout is open.
function useWakeLock(active) {
  useEffect(() => {
    if (!active || !('wakeLock' in navigator)) return
    let lock = null, cancelled = false
    const req = () => navigator.wakeLock.request('screen').then(l => { if (cancelled) l.release(); else lock = l }).catch(() => {})
    req()
    const onVis = () => { if (document.visibilityState === 'visible') req() }
    document.addEventListener('visibilitychange', onVis)
    return () => { cancelled = true; lock?.release?.(); document.removeEventListener('visibilitychange', onVis) }
  }, [active])
}

const fmtSecs = (s) => { const t = Math.max(0, Math.ceil(s - 0.001)); return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}` }
const num = (v) => (v === '' || v == null || Number.isNaN(Number(v)) ? null : Number(v))

// ════════════════════════════════════════════════════════════════════════
// Page
// ════════════════════════════════════════════════════════════════════════
const VIEWS = [
  { id: 'today', label: 'Today' },
  { id: 'plan', label: 'Plan' },
  { id: 'progress', label: 'Progress' },
]

export default function Health() {
  const { user } = useAuth()
  const h = useHealth(user?.id)
  const now = useNow()
  const [view, setView] = useState('today')

  if (h.loading) return <div className="hl-page"><div className="hl-empty">Loading…</div></div>

  const plan = h.planRow?.plan
  if (!plan) {
    return (
      <div className="hl-page">
        <Header now={now} />
        {h.error && <div className="hl-error">Couldn't load: {h.error}</div>}
        <div className="hl-empty-card">
          <div className="hl-empty-title">No health plan yet</div>
          <div className="hl-empty-text">
            Once a plan is added to your account, this tab shows today's workout, what to eat right now,
            sleep and recovery targets, and your progress over time.
          </div>
        </div>
      </div>
    )
  }

  const settings = settingsOf(plan, h.planRow.state)
  const ctx = { plan, settings, state: h.planRow.state || {}, now, ...h }

  return (
    <div className="hl-page">
      <Header now={now} settings={settings}>
        <div className="hl-seg" role="tablist">
          {VIEWS.map(v => (
            <button key={v.id} role="tab" aria-selected={view === v.id}
              className={view === v.id ? 'on' : ''} onClick={() => setView(v.id)}>{v.label}</button>
          ))}
        </div>
      </Header>
      {h.error && <div className="hl-error">Couldn't save or load: {h.error}</div>}
      {view === 'today' && <TodayView ctx={ctx} onGo={setView} />}
      {view === 'plan' && <PlanView ctx={ctx} />}
      {view === 'progress' && <ProgressView ctx={ctx} />}
    </div>
  )
}

function Header({ now, settings, children }) {
  const week = settings ? planWeek(now, settings) : null
  let sub = format(now, 'EEEE · MMMM d')
  if (settings?.start_date) {
    sub += week === 0
      ? ` · plan starts ${format(parseISO(settings.start_date), 'EEE, MMM d')}`
      : ` · week ${week}`
  }
  return (
    <div className="hl-head">
      <div>
        <div className="hl-title">Health</div>
        <div className="hl-sub">{sub}</div>
      </div>
      {children}
    </div>
  )
}

// ════════════════════════════════════════════════════════════════════════
// Today
// ════════════════════════════════════════════════════════════════════════
const SESSION_CHOICES = (plan) => [
  ...Object.entries(plan.workouts || {}).map(([id, w]) => ({ key: `strength:${id}`, kind: 'strength', id, name: w.name })),
  ...Object.entries(plan.cardio || {}).map(([id, c]) => ({ key: `cardio:${id}`, kind: 'cardio', id, name: c.name })),
  { key: 'rest:rest', kind: 'rest', id: 'rest', name: plan.rest?.name || 'Rest' },
]

function TodayView({ ctx, onGo }) {
  const { plan, settings, now, workouts, daily } = ctx
  const today = ymd(now)
  const week = planWeek(now, settings)
  const scheduled = sessionFor(now, plan, settings)
  const row = workouts[today]
  // A row can override what's scheduled ("doing something else today").
  const session = row?.kind
    ? { ...scheduled, kind: row.kind, id: row.workout, name: SESSION_CHOICES(plan).find(c => c.kind === row.kind && c.id === row.workout)?.name || scheduled.name, extra: row.kind === scheduled.kind && row.workout === scheduled.id ? scheduled.extra : null }
    : scheduled
  const minutes = estimateMinutes(session, plan, Math.max(week, 1))
  const day = daily[today] || {}
  const signals = checkinSignals(daily, now, plan.checkins)
  const tips = nudges({ now, plan, settings, week: Math.max(week, 1), session, workoutRow: row, daily: day, minutes, signals })

  const jump = (id) => document.getElementById(`hl-${id}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })

  return (
    <div className="hl-today">
      <WeekStrip ctx={ctx} />
      <div className="hl-grid">
        <div className="hl-col">
          <NowCard tips={tips} onAction={(a) => jump(a)} />
          <TrainCard ctx={ctx} session={session} scheduled={scheduled} minutes={minutes} week={week} row={row} />
        </div>
        <div className="hl-col">
          <FuelCard ctx={ctx} session={session} day={day} />
          <RecoveryCard ctx={ctx} session={session} day={day} week={week} />
          <CheckinsCard ctx={ctx} week={week} onGo={onGo} signals={signals} />
        </div>
      </div>
    </div>
  )
}

function WeekStrip({ ctx }) {
  const { plan, settings, now, workouts } = ctx
  const days = weekDays(now)
  const stats = days.map(d => ({ d, ...dayStatus(d, now, plan, settings, workouts) }))
  const planned = stats.filter(s => s.status !== 'rest').length
  const done = stats.filter(s => s.status === 'done' && s.session.kind !== 'rest').length
  return (
    <div className="hl-week">
      <div className="hl-week-days">
        {stats.map(({ d, session, status }) => (
          <div key={ymd(d)} className={`hl-wd ${status}${ymd(d) === ymd(now) ? ' is-today' : ''}`}
            title={`${format(d, 'EEEE')}: ${session.name}`}>
            <span className="hl-wd-name">{format(d, 'EEEEE')}</span>
            <span className="hl-wd-dot">{status === 'done' ? '✓' : ''}</span>
            <span className="hl-wd-kind">{session.kind === 'strength' ? session.id : session.kind === 'cardio' ? shortCardio(session.id) : '·'}</span>
          </div>
        ))}
      </div>
      <div className="hl-week-sum">
        <div className="hl-big">{done}<span>/{planned}</span></div>
        <div className="hl-label">sessions this week</div>
      </div>
    </div>
  )
}
const shortCardio = (id) => ({ easy: 'E', intervals: 'I', fun: 'F' }[id] || 'C')

function NowCard({ tips, onAction }) {
  if (!tips.length) return null
  return (
    <section className="hl-card hl-now" id="hl-now">
      <div className="hl-card-head"><span className="hl-kicker">Right now</span></div>
      <ul className="hl-tips">
        {tips.map(t => (
          <li key={t.id}>
            <span className="hl-tip-icon" aria-hidden>{t.icon}</span>
            <span className="hl-tip-text">{t.text}</span>
            {t.action && <button className="hl-link" onClick={() => onAction(t.action)}>Go</button>}
          </li>
        ))}
      </ul>
    </section>
  )
}

// ── training ──────────────────────────────────────────────────────────────
function TrainCard({ ctx, session, scheduled, minutes, week, row }) {
  const { plan, now, saveWorkout } = ctx
  const today = ymd(now)
  const started = !!row?.started_at
  const done = !!row?.completed
  const [open, setOpen] = useState(started && !done)
  useWakeLock(open && !done)

  const choose = (key) => {
    const c = SESSION_CHOICES(plan).find(x => x.key === key)
    if (!c) return
    saveWorkout(today, { kind: c.kind, workout: c.id })
  }
  const start = () => {
    primeAudio()
    saveWorkout(today, { kind: session.kind, workout: session.id, started_at: row?.started_at || new Date().toISOString(), completed: false })
    setOpen(true)
  }
  const finish = (extra = {}) => {
    const startedAt = row?.started_at ? new Date(row.started_at) : null
    const dur = startedAt ? Math.max(1, Math.round((Date.now() - startedAt) / 60000)) : minutes
    saveWorkout(today, {
      kind: session.kind, workout: session.id, completed: true,
      finished_at: new Date().toISOString(), duration_min: extra.duration_min ?? dur, ...extra,
    })
    setOpen(false)
  }
  const reopen = () => { saveWorkout(today, { completed: false }); setOpen(true) }

  const learning = isLearningWeek(week, plan)
  const kindClass = session.kind === 'strength' ? 'strength' : session.kind === 'cardio' ? 'cardio' : 'rest'
  const swapped = row?.kind && (row.kind !== scheduled.kind || row.workout !== scheduled.id)

  return (
    <section className={`hl-card hl-train ${kindClass}`} id="hl-train">
      <div className="hl-card-head">
        <span className="hl-kicker">Today's training{swapped ? ' · swapped' : ''}</span>
        <select className="hl-swap" aria-label="Change today's session" value={`${session.kind}:${session.id}`}
          onChange={e => choose(e.target.value)}>
          {SESSION_CHOICES(plan).map(c => <option key={c.key} value={c.key}>{c.name}</option>)}
        </select>
      </div>
      <div className="hl-train-hero">
        <div>
          <div className="hl-train-name">{session.name}</div>
          <div className="hl-train-meta">
            {minutes != null && <span>{minutesLabel(minutes)}</span>}
            {session.extra && <span>then {session.extra.label}</span>}
            {learning && session.kind === 'strength' && <span className="hl-pill">learning week</span>}
            {done && <span className="hl-pill good">done{row?.duration_min ? ` · ${row.duration_min} min` : ''}</span>}
          </div>
        </div>
        {session.kind !== 'rest' && !done && !open && (
          <button className="hl-cta" onClick={start}>{started ? 'Resume' : 'Start'}</button>
        )}
        {done && <button className="btn-ghost hl-small" onClick={reopen}>Edit</button>}
        {open && !done && <button className="btn-ghost hl-small" onClick={() => setOpen(false)}>Hide</button>}
      </div>

      {!open && !done && session.kind === 'strength' && (
        <ExercisePreview plan={plan} session={session} week={week} />
      )}
      {!open && !done && session.kind === 'cardio' && (
        <div className="hl-muted-block">{plan.cardio[session.id]?.how}</div>
      )}

      {open && !done && session.kind === 'strength' && (
        <StrengthSession ctx={ctx} session={session} week={week} row={row} onFinish={finish} />
      )}
      {open && !done && session.kind === 'cardio' && (
        <CardioSession ctx={ctx} session={session} row={row} onFinish={finish} />
      )}
      {session.kind === 'rest' && <RestDay ctx={ctx} row={row} />}
      {done && session.kind === 'strength' && <StrengthSummary ctx={ctx} session={session} row={row} />}
    </section>
  )
}

function ExercisePreview({ plan, session, week }) {
  const w = plan.workouts[session.id]
  return (
    <ol className="hl-preview">
      {w.exercises.map(ex => (
        <li key={ex.id}><span>{ex.name}</span><span className="hl-mono">{targetLabel(ex, week, plan)}</span></li>
      ))}
    </ol>
  )
}

function StrengthSession({ ctx, session, week, row, onFinish }) {
  const { plan, settings, now, workouts, saveWorkout } = ctx
  const today = ymd(now)
  const unit = settings.unit || 'lb'
  const w = plan.workouts[session.id]
  const data = row?.data || {}
  const sets = data.sets || {}
  const history = useMemo(
    () => Object.values(workouts).filter(r => r.data?.sets).sort((a, b) => (a.date < b.date ? 1 : -1)),
    [workouts]
  )
  const [rest, setRest] = useState(null) // { until, label }
  const [openEx, setOpenEx] = useState(null)

  const setData = (patch) => saveWorkout(today, { data: { ...data, ...patch } })
  const rowsFor = (ex) => {
    const n = Math.max(targetSets(ex, week, plan), (sets[ex.id] || []).length)
    return Array.from({ length: n }, (_, i) => sets[ex.id]?.[i] || {})
  }
  const updateSet = (ex, i, patch) => {
    const list = rowsFor(ex).map((s, j) => (j === i ? { ...s, ...patch } : s))
    setData({ sets: { ...sets, [ex.id]: list } })
  }
  const toggleDone = (ex, i, cur) => {
    const last = lastSetsFor(ex.id, history, today)
    const fill = {}
    // Checking an empty set fills it from last time, so "same as before" is one tap.
    if (!cur.done) {
      const prev = last?.sets[i] || last?.sets[last.sets.length - 1]
      if (ex.type === 'time') { if (cur.s == null || cur.s === '') fill.s = prev?.s ?? ex.seconds[0] }
      else {
        if ((cur.r == null || cur.r === '') && prev?.r != null) fill.r = prev.r
        if (ex.type === 'weight' && (cur.w == null || cur.w === '') && prev?.w != null) fill.w = prev.w
      }
    }
    updateSet(ex, i, { ...fill, done: !cur.done })
    if (!cur.done) setRest({ until: Date.now() + (ex.rest || 75) * 1000, label: ex.name, total: ex.rest || 75 })
  }
  const addSet = (ex) => setData({ sets: { ...sets, [ex.id]: [...rowsFor(ex), {}] } })
  const warm = !!data.warmup
  const extraDone = !!data.extra_done

  const total = w.exercises.reduce((a, ex) => a + targetSets(ex, week, plan), 0)
  const doneCount = w.exercises.reduce((a, ex) => a + rowsFor(ex).filter(s => s.done).length, 0)

  return (
    <div className="hl-session">
      <div className="hl-progressbar" aria-label={`${doneCount} of ${total} sets`}>
        <span style={{ width: `${Math.min(100, (doneCount / total) * 100)}%` }} />
      </div>
      <button className={`hl-check-row${warm ? ' on' : ''}`} onClick={() => setData({ warmup: !warm })}>
        <span className="hl-box">{warm ? '✓' : ''}</span>
        <span><b>Warm-up.</b> {plan.warmup}</span>
      </button>
      {isLearningWeek(week, plan) && <div className="hl-note">{plan.learning_note}</div>}

      {w.exercises.map(ex => {
        const hint = progressionHint(ex, history, today, week, plan, unit)
        const last = lastSetsFor(ex.id, history, today)
        const list = rowsFor(ex)
        const allDone = list.length && list.every(s => s.done)
        return (
          <div key={ex.id} className={`hl-ex${allDone ? ' complete' : ''}`}>
            <div className="hl-ex-head">
              <div>
                <div className="hl-ex-name">{ex.name}</div>
                <div className="hl-ex-target">{targetLabel(ex, week, plan)} · rest {fmtSecs(ex.rest || 75)}</div>
              </div>
              <button className="hl-link" onClick={() => setOpenEx(openEx === ex.id ? null : ex.id)}>
                {openEx === ex.id ? 'Hide' : 'How to'}
              </button>
            </div>
            <div className={`hl-hint ${hint.tone}`}>{hint.tone === 'up' ? '↑ ' : ''}{hint.text}</div>
            {openEx === ex.id && (
              <div className="hl-howto">
                <ul>{(ex.cues || []).map(c => <li key={c}>{c}</li>)}</ul>
                {ex.note && <div className="hl-warn">{ex.note}</div>}
                <div className="hl-fine">General technique cues. Have a coach or experienced lifter check your form.</div>
              </div>
            )}
            <div className="hl-sets">
              {list.map((s, i) => {
                const prev = last?.sets[i]
                return (
                  <div key={i} className={`hl-set${s.done ? ' done' : ''}`}>
                    <span className="hl-set-n">{i + 1}</span>
                    {ex.type === 'weight' && (
                      <label className="hl-field">
                        <input inputMode="decimal" type="number" min="0" step="any"
                          placeholder={prev?.w != null ? String(prev.w) : '–'}
                          value={s.w ?? ''} onChange={e => updateSet(ex, i, { w: e.target.value })} />
                        <span>{unit}</span>
                      </label>
                    )}
                    {ex.type !== 'time' ? (
                      <label className="hl-field">
                        <input inputMode="numeric" type="number" min="0"
                          placeholder={prev?.r != null ? String(prev.r) : ex.reps ? `${ex.reps[0]}–${ex.reps[1]}` : 'reps'}
                          value={s.r ?? ''} onChange={e => updateSet(ex, i, { r: e.target.value })} />
                        <span>reps</span>
                      </label>
                    ) : (
                      <HoldTimer ex={ex} value={s.s} onChange={(v) => updateSet(ex, i, { s: v })} />
                    )}
                    <button className="hl-set-done" aria-label={s.done ? 'Mark set not done' : 'Mark set done'}
                      onClick={() => toggleDone(ex, i, s)}>{s.done ? '✓' : ''}</button>
                  </div>
                )
              })}
              <button className="hl-link hl-addset" onClick={() => addSet(ex)}>+ set</button>
            </div>
          </div>
        )
      })}

      {session.extra && (
        <button className={`hl-check-row${extraDone ? ' on' : ''}`} onClick={() => setData({ extra_done: !extraDone })}>
          <span className="hl-box">{extraDone ? '✓' : ''}</span>
          <span><b>Finish:</b> {session.extra.label}</span>
        </button>
      )}

      <div className="hl-session-foot">
        <span className="hl-mono">{doneCount}/{total} sets</span>
        <button className="hl-cta" onClick={() => onFinish()}>Finish workout</button>
      </div>

      {rest && <RestTimer rest={rest} onDone={() => setRest(null)} onAdd={(s) => setRest(r => ({ ...r, until: r.until + s * 1000, total: r.total + s }))} />}
    </div>
  )
}

function RestTimer({ rest, onDone, onAdd }) {
  const [left, setLeft] = useState(() => (rest.until - Date.now()) / 1000)
  useEffect(() => {
    const t = setInterval(() => {
      const l = (rest.until - Date.now()) / 1000
      setLeft(l)
      if (l <= 0) { clearInterval(t); beep(2); setTimeout(onDone, 600) }
    }, 250)
    return () => clearInterval(t)
  }, [rest.until]) // eslint-disable-line react-hooks/exhaustive-deps
  const pct = Math.max(0, Math.min(100, (left / rest.total) * 100))
  return (
    <div className="hl-rest" role="timer" aria-live="polite">
      <div className="hl-rest-bar"><span style={{ width: `${pct}%` }} /></div>
      <div className="hl-rest-body">
        <div>
          <div className="hl-rest-time">{fmtSecs(left)}</div>
          <div className="hl-rest-label">Rest · {rest.label}</div>
        </div>
        <div className="hl-rest-actions">
          <button className="btn-ghost hl-small" onClick={() => onAdd(15)}>+15s</button>
          <button className="btn-ghost hl-small" onClick={onDone}>Skip</button>
        </div>
      </div>
    </div>
  )
}

function HoldTimer({ ex, value, onChange: onChangeProp }) {
  const [running, setRunning] = useState(null) // start ms
  const [, tick] = useState(0)
  const cb = useRef(onChangeProp)
  cb.current = onChangeProp
  const onChange = (v) => cb.current(v)
  useEffect(() => {
    if (!running) return
    const t = setInterval(() => {
      tick(x => x + 1)
      const s = (Date.now() - running) / 1000
      if (s >= ex.seconds[1]) { beep(2); onChange(String(ex.seconds[1])); setRunning(null) }
    }, 200)
    return () => clearInterval(t)
  }, [running]) // eslint-disable-line react-hooks/exhaustive-deps
  const elapsed = running ? Math.floor((Date.now() - running) / 1000) : null
  return (
    <div className="hl-hold">
      <label className="hl-field">
        <input inputMode="numeric" type="number" min="0" placeholder={`${ex.seconds[0]}–${ex.seconds[1]}`}
          value={running ? elapsed : (value ?? '')} readOnly={!!running} onChange={e => onChange(e.target.value)} />
        <span>s</span>
      </label>
      <button className="btn-ghost hl-small" onClick={() => {
        primeAudio()
        if (running) { onChange(String(elapsed)); setRunning(null) } else setRunning(Date.now())
      }}>{running ? 'Stop' : '▶ Hold'}</button>
    </div>
  )
}

function StrengthSummary({ ctx, session, row }) {
  const { plan, settings } = ctx
  const w = plan.workouts[session.id]
  const unit = settings.unit || 'lb'
  const sets = row?.data?.sets || {}
  const lines = (w?.exercises || []).map(ex => {
    const done = (sets[ex.id] || []).filter(s => s.done)
    if (!done.length) return null
    const txt = done.map(s => ex.type === 'time' ? `${s.s ?? '?'}s` : ex.type === 'weight' && num(s.w) != null ? `${s.w}×${s.r ?? '?'}` : `${s.r ?? '?'}`).join('  ')
    return { name: ex.name, txt }
  }).filter(Boolean)
  if (!lines.length) return <div className="hl-muted-block">Marked done without set logs.</div>
  return (
    <div className="hl-summary">
      {lines.map(l => <div key={l.name}><span>{l.name}</span><span className="hl-mono">{l.txt}</span></div>)}
      <div className="hl-fine">Weights in {unit}.</div>
    </div>
  )
}

function CardioSession({ ctx, session, row, onFinish }) {
  const { plan, now, saveWorkout } = ctx
  const c = plan.cardio[session.id]
  const data = row?.data || {}
  const cardio = data.cardio || {}
  const setCardio = (patch) => saveWorkout(ymd(now), { data: { ...data, cardio: { ...cardio, ...patch } } })
  const mins = Array.isArray(c.minutes) ? c.minutes : null
  const options = mins ? uniq([mins[0], Math.round((mins[0] + mins[1]) / 2 / 5) * 5, mins[1]]) : []

  return (
    <div className="hl-session">
      <div className="hl-muted-block">{c.how}</div>
      {c.safety && <div className="hl-warn">{c.safety}</div>}
      {c.options && (
        <div className="hl-chips" role="group" aria-label="Activity">
          {c.options.map(o => (
            <button key={o} className={`hl-chip${cardio.activity === o ? ' on' : ''}`} onClick={() => setCardio({ activity: o })}>{o}</button>
          ))}
        </div>
      )}
      {c.rounds ? (
        <IntervalTimer c={c} onComplete={() => setCardio({ rounds: c.rounds })} />
      ) : (
        <div className="hl-mins">
          <span className="hl-label">Minutes</span>
          <div className="hl-chips">
            {options.map(m => (
              <button key={m} className={`hl-chip${Number(cardio.minutes) === m ? ' on' : ''}`} onClick={() => setCardio({ minutes: m })}>{m}</button>
            ))}
            <input className="hl-mini-input" inputMode="numeric" type="number" min="0" placeholder="other"
              value={options.includes(Number(cardio.minutes)) ? '' : (cardio.minutes ?? '')}
              onChange={e => setCardio({ minutes: e.target.value })} />
          </div>
        </div>
      )}
      <div className="hl-session-foot">
        <span />
        <button className="hl-cta" onClick={() => onFinish(cardio.minutes ? { duration_min: Number(cardio.minutes) } : {})}>Mark done</button>
      </div>
    </div>
  )
}
const uniq = (a) => [...new Set(a)]

function intervalPhases(c) {
  const p = [{ label: 'Warm-up · easy', secs: c.warmup * 60, tone: 'easy' }]
  for (let i = 1; i <= c.rounds; i++) {
    p.push({ label: `Round ${i}/${c.rounds} · HARD`, secs: c.hard, tone: 'hard' })
    p.push({ label: `Round ${i}/${c.rounds} · easy`, secs: c.easy, tone: 'easy' })
  }
  p.push({ label: 'Cool-down · easy', secs: c.cooldown * 60, tone: 'easy' })
  return p
}

function IntervalTimer({ c, onComplete: onCompleteProp }) {
  const cb = useRef(onCompleteProp)
  cb.current = onCompleteProp
  const onComplete = () => cb.current()
  const phases = useMemo(() => intervalPhases(c), [c])
  const [state, setState] = useState({ idx: 0, endsAt: null, left: phases[0].secs, done: false })
  const total = phases.reduce((a, p) => a + p.secs, 0)

  useEffect(() => {
    if (!state.endsAt) return
    const t = setInterval(() => {
      setState(s => {
        if (!s.endsAt) return s
        const left = (s.endsAt - Date.now()) / 1000
        if (left > 0) return { ...s, left }
        const next = s.idx + 1
        if (next >= phases.length) { beep(3); onComplete(); return { idx: s.idx, endsAt: null, left: 0, done: true } }
        beep(phases[next].tone === 'hard' ? 2 : 1)
        return { idx: next, endsAt: Date.now() + phases[next].secs * 1000 + left * 1000, left: phases[next].secs }
      })
    }, 200)
    return () => clearInterval(t)
  }, [state.endsAt, phases]) // eslint-disable-line react-hooks/exhaustive-deps

  const phase = phases[state.idx]
  const elapsed = phases.slice(0, state.idx).reduce((a, p) => a + p.secs, 0) + (phase.secs - state.left)
  const toggle = () => {
    primeAudio()
    setState(s => (s.endsAt ? { ...s, endsAt: null } : { ...s, endsAt: Date.now() + s.left * 1000 }))
  }
  const skip = () => setState(s => {
    const next = Math.min(s.idx + 1, phases.length - 1)
    return { idx: next, left: phases[next].secs, endsAt: s.endsAt ? Date.now() + phases[next].secs * 1000 : null, done: false }
  })

  return (
    <div className={`hl-interval ${state.done ? 'finished' : phase.tone}`}>
      <div className="hl-interval-label">{state.done ? 'Done' : phase.label}</div>
      <div className="hl-interval-time">{state.done ? '✓' : fmtSecs(state.left)}</div>
      <div className="hl-progressbar"><span style={{ width: `${(elapsed / total) * 100}%` }} /></div>
      <div className="hl-interval-foot">
        <span className="hl-mono">{fmtSecs(elapsed)} / {fmtSecs(total)}</span>
        {!state.done && (
          <div className="hl-rest-actions">
            <button className="btn-ghost hl-small" onClick={skip}>Skip phase</button>
            <button className="hl-cta" onClick={toggle}>{state.endsAt ? 'Pause' : state.left < phase.secs || state.idx ? 'Resume' : 'Start'}</button>
          </div>
        )}
      </div>
    </div>
  )
}

function RestDay({ ctx, row }) {
  const { plan, now, saveWorkout } = ctx
  const walked = !!row?.completed
  return (
    <div className="hl-session">
      <div className="hl-muted-block">{plan.rest?.how}</div>
      <button className={`hl-check-row${walked ? ' on' : ''}`}
        onClick={() => saveWorkout(ymd(now), { kind: 'rest', workout: 'rest', completed: !walked, finished_at: walked ? null : new Date().toISOString() })}>
        <span className="hl-box">{walked ? '✓' : ''}</span>
        <span>Went for a walk</span>
      </button>
    </div>
  )
}

// ── food ──────────────────────────────────────────────────────────────────
function FuelCard({ ctx, session, day }) {
  const { plan, now, saveDaily } = ctx
  const today = ymd(now)
  const diet = plan.diet || {}
  const [lo, hi] = diet.protein || [90, 110]
  const protein = day.protein_g || 0
  const meals = mealsFor(plan, isTrainingDay(session))
  const eaten = day.meals || {}
  const row = ctx.workouts[today]
  const cur = currentMeal(meals, now, { finishedAt: row?.completed ? row.finished_at : null, eaten })
  const calcium = day.calcium || 0
  const [showRules, setShowRules] = useState(false)
  const [custom, setCustom] = useState('')
  const pct = Math.min(100, (protein / hi) * 100)
  const perMeal = Math.round(lo / meals.length / 5) * 5

  const addProtein = (g) => saveDaily(today, { protein_g: Math.max(0, protein + g) })

  return (
    <section className="hl-card" id="hl-fuel">
      <div className="hl-card-head"><span className="hl-kicker">Fuel</span><span className="hl-fine">{diet.summary}</span></div>

      <div className="hl-protein">
        <div className="hl-protein-num">
          <span className="hl-big">{protein}<span> g</span></span>
          <span className="hl-label">protein · goal {lo}–{hi} g</span>
        </div>
        <div className="hl-meter" role="meter" aria-valuemin={0} aria-valuemax={hi} aria-valuenow={protein}>
          <span className={protein >= lo ? 'good' : ''} style={{ width: `${pct}%` }} />
          <i style={{ left: `${(lo / hi) * 100}%` }} title={`${lo} g`} />
        </div>
        <div className="hl-chips hl-food-chips">
          {(diet.protein_foods || []).map(f => (
            <button key={f.label} className="hl-chip" onClick={() => addProtein(f.g)} title={`Adds about ${f.g} g`}>
              {f.label} <b>+{f.g}</b>
            </button>
          ))}
          <form className="hl-custom" onSubmit={e => { e.preventDefault(); const n = num(custom); if (n) { addProtein(n); setCustom('') } }}>
            <input className="hl-mini-input" inputMode="numeric" type="number" placeholder="± g" value={custom} onChange={e => setCustom(e.target.value)} />
            <button className="btn-ghost hl-small" type="submit">Add</button>
          </form>
        </div>
        <div className="hl-fine">Gram counts are typical-serving estimates. Use “± g” with a negative number to correct.</div>
      </div>

      <div className="hl-meals">
        {meals.map(m => {
          const isNow = cur?.id === m.id
          const on = !!eaten[m.id]
          return (
            <div key={m.id} className={`hl-meal${isNow ? ' now' : ''}${on ? ' on' : ''}`}>
              <button className="hl-box" aria-label={`${m.label} ${on ? 'eaten' : 'not eaten'}`}
                onClick={() => saveDaily(today, { meals: { ...eaten, [m.id]: !on } })}>{on ? '✓' : ''}</button>
              <div>
                <div className="hl-meal-name">
                  {m.label}
                  <span className="hl-meal-time">{m.training_only ? 'within ~2 h of training' : `${clock(m.window[0])}–${clock(m.window[1])}`}</span>
                  {isNow && !on && <span className="hl-pill">{m.training_only || now.getHours() + now.getMinutes() / 60 >= m.window[0] ? 'now' : 'next'}</span>}
                </div>
                <div className="hl-meal-text">{m.text}{m.id !== 'post' ? ` Aim for ~${perMeal} g protein.` : ''}</div>
              </div>
            </div>
          )
        })}
      </div>

      <div className="hl-row">
        <span className="hl-label">Calcium-rich servings</span>
        <div className="hl-dots">
          {Array.from({ length: diet.calcium_servings || 3 }, (_, i) => (
            <button key={i} className={`hl-dot${i < calcium ? ' on' : ''}`} aria-label={`${i + 1} servings`}
              onClick={() => saveDaily(today, { calcium: i < calcium ? i : i + 1 })} />
          ))}
        </div>
      </div>

      <button className="hl-link" onClick={() => setShowRules(s => !s)}>{showRules ? 'Hide guidelines' : 'Guidelines'}</button>
      {showRules && (
        <ul className="hl-rules">
          {(diet.guidelines || []).map(g => <li key={g.title}><b>{g.title}:</b> {g.text}</li>)}
          {diet.calcium_note && <li><b>Calcium:</b> {diet.calcium_note}</li>}
        </ul>
      )}
    </section>
  )
}
const clock = (h) => {
  const hh = Math.floor(h), mm = Math.round((h - hh) * 60)
  return `${((hh + 11) % 12) + 1}${mm ? `:${String(mm).padStart(2, '0')}` : ''}${hh < 12 ? 'a' : 'p'}`
}

// ── sleep + skin ──────────────────────────────────────────────────────────
function RecoveryCard({ ctx, session, day, week }) {
  const { plan, settings, now, daily, saveDaily } = ctx
  const today = ymd(now)
  const bt = bedtimeTarget(settings, Math.max(week, 1))
  const last7 = Array.from({ length: 7 }, (_, i) => daily[ymd(subDays(now, i))]?.sleep_hours)
  const avg = average(last7)
  const target = (plan.sleep?.target || [8, 10])[0]
  const sleep = day.sleep_hours
  const setSleep = (v) => saveDaily(today, { sleep_hours: v == null ? null : Math.max(0, Math.min(14, v)) })
  const skin = plan.skin || {}
  const lastPillow = Object.values(daily).filter(d => d.pillowcase).map(d => d.date).sort().pop()
  const pillowDays = lastPillow ? differenceInCalendarDays(now, parseISO(lastPillow)) : null

  return (
    <section className="hl-card" id="hl-sleep">
      <div className="hl-card-head"><span className="hl-kicker">Recovery</span></div>
      <div className="hl-sleep">
        <div>
          <div className="hl-label">Slept last night</div>
          <div className="hl-stepper">
            <button className="btn-ghost hl-small" aria-label="Less sleep" onClick={() => setSleep((sleep ?? target) - 0.5)}>−</button>
            <span className={`hl-big${sleep != null && sleep < target ? ' low' : ''}`}>{sleep ?? '–'}<span> h</span></span>
            <button className="btn-ghost hl-small" aria-label="More sleep" onClick={() => setSleep((sleep ?? target - 0.5) + 0.5)}>+</button>
          </div>
        </div>
        <div className="hl-sleep-stats">
          <div><span className="hl-label">7-night avg</span><span className="hl-mono">{avg != null ? `${avg.toFixed(1)} h` : '–'}</span></div>
          <div><span className="hl-label">Bed tonight</span><span className="hl-mono">{bt.target}</span></div>
          <div><span className="hl-label">Wake</span><span className="hl-mono">{bt.wake}</span></div>
        </div>
      </div>
      <div className="hl-fine">
        {bt.reached ? `Bedtime goal reached (${target}+ h before your wake time).` : `Moves 15 min earlier each week until ${bt.goal}.`} No caffeine after early afternoon.
      </div>

      <div className="hl-skin" id="hl-skin">
        <SkinToggle label="Morning skin" steps={skin.am} on={!!day.skin_am} onToggle={() => saveDaily(today, { skin_am: !day.skin_am })} />
        <SkinToggle label="Night skin" steps={skin.pm} on={!!day.skin_pm} onToggle={() => saveDaily(today, { skin_pm: !day.skin_pm })} />
        <button className={`hl-check-row compact${day.pillowcase ? ' on' : ''}`} onClick={() => saveDaily(today, { pillowcase: !day.pillowcase })}>
          <span className="hl-box">{day.pillowcase ? '✓' : ''}</span>
          <span>Changed pillowcase {pillowDays != null && !day.pillowcase ? <em>· last {pillowDays === 0 ? 'today' : `${pillowDays} d ago`}</em> : null}
            {pillowDays == null && <em>· aim for once or twice a week</em>}</span>
        </button>
      </div>
    </section>
  )
}

function SkinToggle({ label, steps = [], on, onToggle }) {
  return (
    <button className={`hl-check-row compact${on ? ' on' : ''}`} onClick={onToggle}>
      <span className="hl-box">{on ? '✓' : ''}</span>
      <span><b>{label}:</b> {steps.join(' → ')}</span>
    </button>
  )
}

// ── check-ins ─────────────────────────────────────────────────────────────
const RATINGS = [
  { key: 'energy', label: 'Energy', low: 'wiped', high: 'great' },
  { key: 'hunger', label: 'Hunger', low: 'rarely', high: 'constantly' },
  { key: 'strength', label: 'Strength', low: 'weaker', high: 'stronger' },
]

function CheckinsCard({ ctx, week, onGo, signals }) {
  const { plan, settings, state, now, daily, saveDaily, saveState } = ctx
  const today = ymd(now)
  const day = daily[today] || {}
  const ci = plan.checkins || {}
  const kg = settings.unit === 'kg'
  const wu = kg ? 'cm' : 'in'
  const bw = kg ? 'kg' : 'lb'
  const ago = (d) => { const n = signals.daysSince(d); return n === 0 ? 'today' : n === 1 ? 'yesterday' : `${n} days ago` }

  // Weekly check-in answers live on the day they were given.
  const thisWeek = signals.weeks.find(w => w.week === ymd(startOfWeek(now, { weekStartsOn: 1 })))
  const [editing, setEditing] = useState(false)
  const answers = thisWeek || {}
  const locked = signals.weeklyDone && !editing
  // Answers are saved on today's row (carrying over any given earlier this week).
  const rate = (key, v) => saveDaily(today, {
    energy: answers.energy ?? null, hunger: answers.hunger ?? null, strength: answers.strength ?? null, [key]: v,
  })

  const waists = Object.values(daily).filter(d => num(d.waist) != null).sort((a, b) => (a.date < b.date ? 1 : -1))
  const lastW = waists[0]
  const waistSince = lastW ? signals.daysSince(lastW.date) : null
  const [wLo, wHi] = ci.waist_days || [14, 28]
  const waistDue = waistSince == null || waistSince >= wLo

  const [inputs, setInputs] = useState({ weight: '', waist: '', height: '', pain: '' })
  const setIn = (k, v) => setInputs(p => ({ ...p, [k]: v }))
  const logNum = (k) => (e) => { e.preventDefault(); const n = num(inputs[k]); if (n) { saveDaily(today, { [k]: n }); setIn(k, '') } }
  const logPain = (e) => {
    e.preventDefault()
    const t = inputs.pain.trim()
    if (!t) return
    saveDaily(today, { pain: day.pain ? `${day.pain}; ${t}` : t })
    setIn('pain', '')
  }

  const reviewDate = settings.start_date ? addDays(parseISO(settings.start_date), ci.review_days || 28) : null
  const reviewIn = reviewDate ? differenceInCalendarDays(reviewDate, now) : null
  const tasks = state.tasks || {}

  return (
    <section className="hl-card" id="hl-checkins">
      <div className="hl-card-head"><span className="hl-kicker">Check-ins</span></div>

      {signals.eatMore && (
        <div className="hl-warn">
          <b>{signals.eatMore}{signals.weightDrop && signals.eatMore.startsWith('Weight') ? ` (${signals.weightDrop.from} → ${signals.weightDrop.to} ${bw})` : ''}.</b>{' '}
          {signals.eatMore.startsWith('Weight')
            ? 'The goal is to keep growing, so eat a bit more:'
            : "Your plan says if you're constantly tired, hungry or getting weaker, eat more:"} add a snack or a bigger portion at each meal.
        </div>
      )}

      {/* weekly */}
      <div className={`hl-block${!signals.weeklyDone ? ' due' : ''}`}>
        <div className="hl-block-head">
          <div className="hl-row-title">Weekly check-in</div>
          {locked
            ? <button className="hl-link" onClick={() => setEditing(true)}>Change</button>
            : <span className="hl-fine">{signals.weeklyDone ? 'done this week' : 'how was this week?'}</span>}
        </div>
        {RATINGS.map(r => (
          <div key={r.key} className="hl-rating">
            <span className="hl-rating-label">{r.label}</span>
            <div className="hl-rating-btns" role="group" aria-label={`${r.label}, 1 ${r.low} to 5 ${r.high}`}>
              {[1, 2, 3, 4, 5].map(v => (
                <button key={v} disabled={locked}
                  className={`${Number(answers?.[r.key]) === v ? 'on' : ''}${(r.key === 'hunger' ? v >= 4 : v <= 2) ? ' bad' : ''}`}
                  onClick={() => rate(r.key, v)}>{v}</button>
              ))}
            </div>
            <span className="hl-rating-scale">{r.low} → {r.high}</span>
          </div>
        ))}
        {editing && <button className="btn-ghost hl-small" onClick={() => setEditing(false)}>Done</button>}
      </div>

      {/* weight */}
      <div className={`hl-row${signals.weightDue ? ' due' : ''}`}>
        <div>
          <div className="hl-row-title">Weight · weekly</div>
          <div className="hl-fine">
            {signals.lastWeight ? `${signals.lastWeight.weight} ${bw} · ${ago(signals.lastWeight.date)}` : 'Not logged yet'}
            {' · '}morning, after the bathroom, before eating
          </div>
        </div>
        <form className="hl-custom" onSubmit={logNum('weight')}>
          <input className="hl-mini-input" inputMode="decimal" type="number" step="0.1" placeholder={bw} value={inputs.weight} onChange={e => setIn('weight', e.target.value)} />
          <button className="btn-ghost hl-small" type="submit">Log</button>
        </form>
      </div>

      {/* waist */}
      <div className={`hl-row${waistDue ? ' due' : ''}`}>
        <div>
          <div className="hl-row-title">Waist · every 2–4 weeks</div>
          <div className="hl-fine">
            {lastW ? `${lastW.waist} ${wu} · ${ago(lastW.date)}` : 'Not measured yet'}
            {waistDue ? (waistSince != null && waistSince >= wHi ? ' · overdue' : ' · due') : ` · next in ${wLo - waistSince} days`}
          </div>
        </div>
        <form className="hl-custom" onSubmit={logNum('waist')}>
          <input className="hl-mini-input" inputMode="decimal" type="number" step="0.1" placeholder={wu} value={inputs.waist} onChange={e => setIn('waist', e.target.value)} />
          <button className="btn-ghost hl-small" type="submit">Log</button>
        </form>
      </div>

      {/* photos */}
      <div className={`hl-row${signals.photosDue ? ' due' : ''}`}>
        <div>
          <div className="hl-row-title">Progress photos · every 4 weeks</div>
          <div className="hl-fine">
            {signals.lastPhotos ? `Last ${ago(signals.lastPhotos.date)}` : 'None yet'} · same spot, light and pose. Photos stay on your phone.
          </div>
        </div>
        <button className={`btn-ghost hl-small${day.photos ? ' hl-on' : ''}`} onClick={() => saveDaily(today, { photos: !day.photos })}>
          {day.photos ? '✓ Taken' : 'Took them'}
        </button>
      </div>

      {/* height */}
      <div className={`hl-row${signals.heightDue ? ' due' : ''}`}>
        <div>
          <div className="hl-row-title">Height · every 2–3 months</div>
          <div className="hl-fine">
            {signals.lastHeight ? `${signals.lastHeight.height} ${wu} · ${ago(signals.lastHeight.date)}` : 'Not measured yet'} · against a wall, same time of day
          </div>
        </div>
        <form className="hl-custom" onSubmit={logNum('height')}>
          <input className="hl-mini-input" inputMode="decimal" type="number" step="0.1" placeholder={wu} value={inputs.height} onChange={e => setIn('height', e.target.value)} />
          <button className="btn-ghost hl-small" type="submit">Log</button>
        </form>
      </div>

      {/* pain */}
      <div className={`hl-row${signals.painRepeat ? ' due' : ''}`}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div className="hl-row-title">Something hurt?</div>
          <div className="hl-fine">
            {day.pain ? `Today: ${day.pain}` : signals.pains.length ? `${signals.pains.length} in the last 2 weeks` : 'Sharp or joint pain means stop and get it checked.'}
          </div>
          <form className="hl-custom hl-pain" onSubmit={logPain}>
            <input placeholder="Where, and during what?" value={inputs.pain} onChange={e => setIn('pain', e.target.value)} />
            <button className="btn-ghost hl-small" type="submit">Log</button>
          </form>
        </div>
      </div>

      {reviewDate && (
        <div className={`hl-row${reviewIn <= 0 ? ' due' : ''}`}>
          <div>
            <div className="hl-row-title">4-week review</div>
            <div className="hl-fine">
              {reviewIn > 0 ? `${format(reviewDate, 'EEE, MMM d')} · in ${reviewIn} days` : 'Review lifts, sleep, weight and waist, then adjust.'}
            </div>
          </div>
          {reviewIn <= 0 && <button className="btn-ghost hl-small" onClick={() => onGo('progress')}>Open</button>}
        </div>
      )}
      {(ci.tasks || []).map(t => (
        <button key={t.id} className={`hl-check-row compact${tasks[t.id] ? ' on' : ''}`}
          onClick={() => saveState({ tasks: { ...tasks, [t.id]: !tasks[t.id] } })}>
          <span className="hl-box">{tasks[t.id] ? '✓' : ''}</span><span>{t.label}</span>
        </button>
      ))}
    </section>
  )
}

// ════════════════════════════════════════════════════════════════════════
// Plan (reference + settings)
// ════════════════════════════════════════════════════════════════════════
const DAY_ORDER = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const DAY_NAMES = { mon: 'Monday', tue: 'Tuesday', wed: 'Wednesday', thu: 'Thursday', fri: 'Friday', sat: 'Saturday', sun: 'Sunday' }

function PlanView({ ctx }) {
  const { plan, settings, now } = ctx
  const week = Math.max(planWeek(now, settings), 1)
  const todayKey = format(now, 'EEE').toLowerCase()
  const describe = (k) => {
    const e = plan.schedule[k]
    if (!e || e.kind === 'rest') return plan.rest?.name || 'Rest'
    if (e.kind === 'strength') {
      const name = e.workout === 'alternate' ? (e.note || 'Alternating') : plan.workouts[e.workout]?.name
      return `${name}${e.extra ? `, then ${e.extra.label}` : ''}`
    }
    const c = plan.cardio[e.cardio]
    return `${c?.name}${c?.minutes ? `, ${Array.isArray(c.minutes) ? `${c.minutes[0]}–${c.minutes[1]}` : c.minutes} min` : c?.rounds ? `, ~${estimateMinutes({ kind: 'cardio', id: e.cardio }, plan, week)} min` : ''}`
  }

  return (
    <div className="hl-plan">
      <section className="hl-card hl-goal"><div className="hl-kicker">Goal</div><p>{plan.goal}</p></section>

      <section className="hl-card">
        <div className="hl-card-head"><span className="hl-kicker">Week</span></div>
        <div className="hl-sched">
          {DAY_ORDER.map(k => (
            <div key={k} className={`hl-sched-row${k === todayKey ? ' today' : ''}`}>
              <span>{DAY_NAMES[k]}</span><span>{describe(k)}</span>
            </div>
          ))}
        </div>
        <div className="hl-fine">{plan.warmup} {plan.learning_note}</div>
      </section>

      <div className="hl-plan-grid">
        {Object.entries(plan.workouts).map(([id, w]) => (
          <section key={id} className="hl-card">
            <div className="hl-card-head"><span className="hl-kicker">{w.name}</span><span className="hl-fine">{minutesLabel(estimateMinutes({ kind: 'strength', id }, plan, week))}</span></div>
            {w.exercises.map(ex => (
              <details key={ex.id} className="hl-detail">
                <summary><span>{ex.name}</span><span className="hl-mono">{targetLabel(ex, 3, plan)}</span></summary>
                <ul>{(ex.cues || []).map(c => <li key={c}>{c}</li>)}</ul>
                {ex.note && <div className="hl-warn">{ex.note}</div>}
                <div className="hl-fine">Rest {fmtSecs(ex.rest || 75)} between sets.</div>
              </details>
            ))}
          </section>
        ))}
      </div>

      <div className="hl-plan-grid">
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Rules</span></div>
          <ul className="hl-rules">{plan.rules.map(r => <li key={r.title}><b>{r.title}:</b> {r.text}</li>)}</ul>
        </section>
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Cardio</span></div>
          <ul className="hl-rules">
            {Object.values(plan.cardio).map(c => <li key={c.name}><b>{c.name}:</b> {c.how}{c.safety ? ` ${c.safety}` : ''}</li>)}
          </ul>
        </section>
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Food</span></div>
          <ul className="hl-rules">
            <li>{plan.diet.summary}</li>
            {plan.diet.meals.map(m => <li key={m.id}><b>{m.label}:</b> {m.text}</li>)}
            {plan.diet.guidelines.map(g => <li key={g.title}><b>{g.title}:</b> {g.text}</li>)}
            <li><b>Calcium:</b> {plan.diet.calcium_note}</li>
          </ul>
        </section>
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Sleep and recovery</span></div>
          <ul className="hl-rules">{plan.sleep.tips.map(t => <li key={t}>{t}</li>)}</ul>
        </section>
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Skin care</span></div>
          <ul className="hl-rules">
            <li><b>Morning:</b> {plan.skin.am.join(', ')}. {plan.skin.am_note}</li>
            <li><b>Night:</b> {plan.skin.pm.join(', ')}.</li>
            {plan.skin.notes.map(n => <li key={n.title}><b>{n.title}:</b> {n.text}</li>)}
          </ul>
        </section>
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Watch for</span></div>
          <ul className="hl-rules">{(plan.watch_for || []).map(t => <li key={t}>{t}</li>)}</ul>
        </section>
      </div>

      <SettingsCard ctx={ctx} />
    </div>
  )
}

function SettingsCard({ ctx }) {
  const { settings, state, saveState } = ctx
  const [form, setForm] = useState(settings)
  const [saved, setSaved] = useState(false)
  const set = (k, v) => { setForm(f => ({ ...f, [k]: v })); setSaved(false) }
  const save = () => { saveState({ settings: { ...(state.settings || {}), ...form } }); setSaved(true) }
  return (
    <section className="hl-card">
      <div className="hl-card-head"><span className="hl-kicker">Settings</span></div>
      <div className="hl-settings">
        <label><span>Plan start (week 1)</span><input type="date" value={form.start_date || ''} onChange={e => set('start_date', e.target.value)} /></label>
        <label><span>Wake time</span><input type="time" value={form.wake_time || ''} onChange={e => set('wake_time', e.target.value)} /></label>
        <label><span>Current bedtime</span><input type="time" value={form.bedtime_start || ''} onChange={e => set('bedtime_start', e.target.value)} /></label>
        <label><span>Sleep goal (h)</span><input type="number" min="6" max="10" step="0.5" value={form.target_sleep_hours ?? 8} onChange={e => set('target_sleep_hours', Number(e.target.value))} /></label>
        <label><span>Weight unit</span>
          <select value={form.unit || 'lb'} onChange={e => set('unit', e.target.value)}><option value="lb">lb</option><option value="kg">kg</option></select>
        </label>
      </div>
      <div className="hl-session-foot">
        <span className="hl-fine">“Current bedtime” is where the 15-min-per-week shift starts.</span>
        <button className="hl-cta" onClick={save}>{saved ? 'Saved' : 'Save'}</button>
      </div>
    </section>
  )
}

// ════════════════════════════════════════════════════════════════════════
// Progress
// ════════════════════════════════════════════════════════════════════════
function ProgressView({ ctx }) {
  const { plan, settings, now, workouts, daily } = ctx
  const unit = settings.unit || 'lb'

  // Sessions per week, last 8 weeks (Mon–Sun), counting only days from the
  // plan start up to today, so early weeks and the rest of this week don't
  // inflate the "planned" count.
  const todayStr = ymd(now)
  const startStr = settings.start_date || '0000-01-01'
  const weeks = Array.from({ length: 8 }, (_, i) => {
    const start = startOfWeek(subDays(now, 7 * (7 - i)), { weekStartsOn: 1 })
    const days = Array.from({ length: 7 }, (_, j) => addDays(start, j))
      .filter(d => ymd(d) >= startStr && ymd(d) <= todayStr)
    const planned = days.filter(d => isTrainingDay(sessionFor(d, plan, settings))).length
    const done = days.filter(d => workouts[ymd(d)]?.completed && workouts[ymd(d)]?.kind !== 'rest').length
    return { label: format(start, 'MMM d'), value: done, max: planned, active: days.length > 0 }
  }).filter(w => w.active)
  const chartWeeks = weeks.length ? weeks : [{ label: format(startOfWeek(now, { weekStartsOn: 1 }), 'MMM d'), value: 0, max: 0 }]

  const last14 = Array.from({ length: 14 }, (_, i) => subDays(now, 13 - i))
  const sleepBars = last14.map(d => ({ label: format(d, 'EEE d'), value: num(daily[ymd(d)]?.sleep_hours) }))
  const proteinBars = last14.map(d => ({ label: format(d, 'EEE d'), value: daily[ymd(d)]?.protein_g ?? null }))

  // Lift history per exercise.
  const history = Object.values(workouts).filter(r => r.data?.sets).sort((a, b) => (a.date < b.date ? 1 : -1))
  const exercises = Object.values(plan.workouts).flatMap(w => w.exercises)
  const lifts = exercises.map(ex => {
    const sessions = history.map(r => ({ date: r.date, sets: (r.data.sets[ex.id] || []).filter(s => s.done) })).filter(s => s.sets.length).slice(0, 4)
    return { ex, sessions }
  })

  const waists = Object.values(daily).filter(d => num(d.waist) != null).sort((a, b) => (a.date < b.date ? -1 : 1))
  const weights = Object.values(daily).filter(d => num(d.weight) != null).sort((a, b) => (a.date < b.date ? -1 : 1))
  const bw = unit === 'kg' ? 'kg' : 'lb'
  const signals = checkinSignals(daily, now, plan.checkins)
  const pains = Object.values(daily).filter(d => d.pain).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 8)
  const sleepAvg = average(sleepBars.map(b => b.value))
  const proteinAvg = average(proteinBars.map(b => b.value).filter(v => v))
  const [pLo] = plan.diet?.protein || [90, 110]
  const sleepGoal = settings.target_sleep_hours || 8
  const wu = unit === 'kg' ? 'cm' : 'in'

  return (
    <div className="hl-progress">
      <div className="hl-stats">
        <Stat label="Sessions, last 4 weeks" value={`${weeks.slice(-4).reduce((a, w) => a + w.value, 0)}/${weeks.slice(-4).reduce((a, w) => a + w.max, 0)}`} />
        <Stat label="Avg sleep, 14 nights" value={sleepAvg != null ? `${sleepAvg.toFixed(1)} h` : '–'} warn={sleepAvg != null && sleepAvg < sleepGoal} />
        <Stat label="Avg protein, logged days" value={proteinAvg != null ? `${Math.round(proteinAvg)} g` : '–'} warn={proteinAvg != null && proteinAvg < pLo} />
        <Stat label="Weight" value={weights.length ? `${weights[weights.length - 1].weight} ${bw}` : '–'} warn={!!signals.weightDrop}
          sub={weights.length > 1 ? `${(weights[weights.length - 1].weight - weights[0].weight).toFixed(1)} ${bw} since ${format(parseISO(weights[0].date), 'MMM d')}` : null} />
        <Stat label="Waist" value={waists.length ? `${waists[waists.length - 1].waist} ${wu}` : '–'}
          sub={waists.length > 1 ? `${(waists[waists.length - 1].waist - waists[0].waist).toFixed(1)} ${wu} since ${format(parseISO(waists[0].date), 'MMM d')}` : null} />
      </div>

      <div className="hl-plan-grid">
        <Bars title="Sessions per week" data={chartWeeks} max={Math.max(...chartWeeks.map(w => w.max), 1)} goalOf={(d) => d.max} fmt={(v, d) => `${v}/${d.max}`} />
        <Bars title="Sleep (hours)" data={sleepBars} max={10} goal={sleepGoal} fmt={(v) => `${v} h`} />
        <Bars title="Protein (g)" data={proteinBars} max={Math.max(140, ...proteinBars.map(b => b.value || 0))} goal={pLo} fmt={(v) => `${v} g`} />
      </div>

      <section className="hl-card">
        <div className="hl-card-head"><span className="hl-kicker">Lifts · last 4 sessions</span><span className="hl-fine">weight × reps, {unit}</span></div>
        <div className="hl-lifts">
          {lifts.map(({ ex, sessions }) => (
            <div key={ex.id} className="hl-lift">
              <span className="hl-lift-name">{ex.name}</span>
              <span className="hl-lift-hist">
                {sessions.length === 0 ? <em>no logs yet</em> : [...sessions].reverse().map(s => (
                  <span key={s.date} title={format(parseISO(s.date), 'EEE, MMM d')}>{bestSet(ex, s.sets)}</span>
                ))}
              </span>
            </div>
          ))}
        </div>
      </section>

      {weights.length > 1 && (
        <Bars title={`Weight (${bw})`} data={weights.slice(-12).map(w => ({ label: format(parseISO(w.date), 'MMM d'), value: Number(w.weight) }))}
          max={Math.max(...weights.map(w => Number(w.weight))) * 1.05} fmt={(v) => `${v} ${bw}`} />
      )}

      {signals.weeks.length > 0 && (
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Weekly check-ins</span><span className="hl-fine">energy · hunger · strength (1–5)</span></div>
          <div className="hl-lifts">
            {signals.weeks.slice(0, 8).map(w => (
              <div key={w.week} className="hl-lift">
                <span>Week of {format(parseISO(w.week), 'MMM d')}{isLowWeek(w) ? <span className="hl-pill warn">low</span> : null}</span>
                <span className="hl-mono">{w.energy ?? '–'} · {w.hunger ?? '–'} · {w.strength ?? '–'}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {pains.length > 0 && (
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Pain log</span></div>
          <div className="hl-lifts">
            {pains.map(p => (
              <div key={p.date} className="hl-lift"><span>{format(parseISO(p.date), 'EEE, MMM d')}</span><span className="hl-mono">{p.pain}</span></div>
            ))}
          </div>
        </section>
      )}

      {waists.length > 0 && (
        <section className="hl-card">
          <div className="hl-card-head"><span className="hl-kicker">Waist log</span></div>
          <div className="hl-lifts">
            {[...waists].reverse().map(w => (
              <div key={w.date} className="hl-lift"><span>{format(parseISO(w.date), 'EEE, MMM d, yyyy')}</span><span className="hl-mono">{w.waist} {wu}</span></div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}

function bestSet(ex, sets) {
  if (ex.type === 'time') return `${Math.max(...sets.map(s => num(s.s) || 0))}s`
  if (ex.type === 'weight') {
    const best = [...sets].sort((a, b) => (num(b.w) || 0) - (num(a.w) || 0) || (num(b.r) || 0) - (num(a.r) || 0))[0]
    return num(best.w) != null ? `${best.w}×${best.r ?? '?'}` : `${best.r ?? '?'}`
  }
  return sets.map(s => s.r ?? '?').join('/')
}

function Stat({ label, value, sub, warn }) {
  return (
    <div className={`hl-stat${warn ? ' warn' : ''}`}>
      <div className="hl-big">{value}</div>
      <div className="hl-label">{label}</div>
      {sub && <div className="hl-fine">{sub}</div>}
    </div>
  )
}

// Single-series bar chart with an optional goal line. Hover/focus shows the value.
function Bars({ title, data, max, goal, goalOf, fmt }) {
  const [hover, setHover] = useState(null)
  const shown = hover != null ? data[hover] : null
  return (
    <section className="hl-card hl-bars-card">
      <div className="hl-card-head">
        <span className="hl-kicker">{title}</span>
        <span className="hl-fine">{shown ? `${shown.label}: ${shown.value == null ? 'no log' : fmt(shown.value, shown)}` : goal != null ? `goal ${goal}` : ''}</span>
      </div>
      <div className="hl-bars" role="img" aria-label={`${title}: ${data.map(d => `${d.label} ${d.value ?? 'none'}`).join(', ')}`}>
        {goal != null && <div className="hl-goal-line" style={{ bottom: `${(goal / max) * 100}%` }} />}
        {data.map((d, i) => {
          const g = goalOf ? goalOf(d) : goal
          const met = d.value != null && g != null && d.value >= g
          return (
            <button key={i} className="hl-bar-slot" onMouseEnter={() => setHover(i)} onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(i)} onBlur={() => setHover(null)} aria-label={`${d.label}: ${d.value ?? 'no log'}`}>
              <span className={`hl-bar${met ? ' met' : ''}${d.value == null ? ' none' : ''}`}
                style={{ height: d.value == null ? '2px' : `${Math.max(2, (d.value / max) * 100)}%` }} />
            </button>
          )
        })}
      </div>
      <div className="hl-bars-axis"><span>{data[0]?.label}</span><span>{data[data.length - 1]?.label}</span></div>
    </section>
  )
}
