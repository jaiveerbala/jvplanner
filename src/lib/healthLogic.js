// Pure logic for the Health tab: no React, no Supabase. Everything here works
// off the plan JSON stored in `health_plans` plus the user's logs, so another
// account with a different plan gets the same behaviour.
import {
  format, parseISO, differenceInCalendarDays, addDays, startOfWeek,
} from 'date-fns'

export const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']
export const ymd = (d) => format(d, 'yyyy-MM-dd')

const toDate = (d) => (typeof d === 'string' ? parseISO(d) : d)

// Settings saved from the app (state.settings) win over the plan's defaults.
export function settingsOf(plan, state) {
  return { ...(plan?.settings || {}), ...(state?.settings || {}) }
}

// 1-based week of the plan, 0 before it starts.
export function planWeek(date, settings) {
  if (!settings?.start_date) return 1
  const days = differenceInCalendarDays(toDate(date), parseISO(settings.start_date))
  return days < 0 ? 0 : Math.floor(days / 7) + 1
}

export const isLearningWeek = (week, plan) =>
  week >= 1 && week <= (plan?.learning_weeks || 0)

// Which workout a strength day uses. "alternate" flips every week, starting
// with `alternate_first` on the first such day on/after the plan start.
function resolveWorkout(entry, date, settings) {
  if (entry.workout !== 'alternate') return entry.workout
  const order = entry.alternate || ['A', 'B']
  const start = settings?.start_date ? parseISO(settings.start_date) : toDate(date)
  const target = DAY_KEYS.indexOf(entry.day)
  let anchor = start
  while (anchor.getDay() !== target) anchor = addDays(anchor, 1)
  const weeks = Math.floor(differenceInCalendarDays(toDate(date), anchor) / 7)
  return order[((weeks % order.length) + order.length) % order.length]
}

// What's planned on a date: { kind, id, name, extra, ... }.
export function sessionFor(date, plan, settings) {
  const d = toDate(date)
  const key = DAY_KEYS[d.getDay()]
  const entry = plan?.schedule?.[key]
  if (!entry) return { kind: 'rest', id: 'rest', name: 'Rest', key }
  if (entry.kind === 'strength') {
    const id = resolveWorkout({ ...entry, day: key }, d, settings)
    const w = plan.workouts?.[id]
    return { kind: 'strength', id, name: w?.name || `Strength ${id}`, extra: entry.extra || null, key }
  }
  if (entry.kind === 'cardio') {
    const c = plan.cardio?.[entry.cardio]
    return { kind: 'cardio', id: entry.cardio, name: c?.name || 'Cardio', extra: entry.extra || null, key }
  }
  return { kind: 'rest', id: 'rest', name: plan.rest?.name || 'Rest', key }
}

export const isTrainingDay = (session) => session.kind !== 'rest'

export function targetSets(ex, week, plan) {
  return isLearningWeek(week, plan) ? Math.min(2, ex.sets) : ex.sets
}

export function targetLabel(ex, week, plan) {
  const sets = targetSets(ex, week, plan)
  const light = isLearningWeek(week, plan) ? ' light' : ''
  if (ex.type === 'time') return `${sets}${light} × ${ex.seconds[0]}–${ex.seconds[1]} s`
  if (!ex.reps) return `${sets}${light} sets · max good reps`
  const side = ex.each ? ` each ${ex.each}` : ''
  return `${sets}${light} × ${ex.reps[0]}–${ex.reps[1]}${side}`
}

// Rough session length, rounded to 5 min. Per set: ~40 s of work (doubled for
// one side at a time) plus the exercise's rest.
export function estimateMinutes(session, plan, week) {
  if (session.kind === 'strength') {
    const w = plan.workouts?.[session.id]
    if (!w) return null
    let sec = (plan.warmup_minutes || 5) * 60
    for (const ex of w.exercises) {
      const sets = targetSets(ex, week, plan)
      const work = ex.type === 'time' ? ex.seconds[1] : 40
      sec += sets * (work * (ex.each ? 2 : 1) + (ex.rest || 75))
    }
    sec += (session.extra?.minutes || 0) * 60
    return Math.round(sec / 300) * 5
  }
  if (session.kind === 'cardio') {
    const c = plan.cardio?.[session.id]
    if (!c) return null
    if (c.rounds) return c.warmup + Math.round((c.rounds * (c.hard + c.easy)) / 60) + c.cooldown
    return c.minutes
  }
  return null
}

export function minutesLabel(m) {
  if (m == null) return ''
  if (Array.isArray(m)) return `${m[0]}–${m[1]} min`
  return `~${m} min`
}

// ── progression ───────────────────────────────────────────────────────────
// history: workout rows (newest first) with data.sets[exId] = [{w, r, s, done}]
export function lastSetsFor(exId, history, beforeDate) {
  for (const row of history) {
    if (beforeDate && row.date >= beforeDate) continue
    const sets = (row.data?.sets?.[exId] || []).filter(s => s.done)
    if (sets.length) return { date: row.date, sets }
  }
  return null
}

export function progressionHint(ex, history, today, week, plan, unit = 'lb') {
  if (isLearningWeek(week, plan)) return { tone: 'info', text: 'Learning weeks: keep it light and focus on form.' }
  const last = lastSetsFor(ex.id, history, today)
  if (!last) return { tone: 'info', text: 'No log yet. Pick a weight you could lift 2 more times at the end of each set.' }

  const want = ex.sets
  const n = (v) => (v === '' || v == null ? null : Number(v))
  if (ex.type === 'time') {
    const secs = last.sets.map(s => n(s.s)).filter(v => v != null)
    const top = ex.seconds[1]
    if (secs.length >= want && secs.every(v => v >= top)) return { tone: 'up', text: `Hit ${top} s on every set last time: make it harder (longer hold or add a reach).` }
    return { tone: 'info', text: `Last: ${secs.join(', ')} s. Aim to add a few seconds.` }
  }
  const reps = last.sets.map(s => n(s.r)).filter(v => v != null)
  const weights = last.sets.map(s => n(s.w)).filter(v => v != null)
  const repText = reps.join(', ')
  const wText = weights.length ? `${Math.max(...weights)} ${unit} × ` : ''
  if (!ex.reps) {
    if (reps.length && Math.min(...reps) < 5 && ex.assist) return { tone: 'info', text: `Last: ${repText}. Under 5 reps: ${ex.assist}` }
    return { tone: 'info', text: `Last: ${repText} reps. Try to add one rep to a set.` }
  }
  const top = ex.reps[1]
  if (reps.length >= want && reps.every(r => r >= top)) {
    return ex.type === 'bodyweight'
      ? { tone: 'up', text: `All sets at ${top} last time: use a harder version.` }
      : { tone: 'up', text: `All sets at ${top} last time (${wText}${repText}): add the smallest weight step.` }
  }
  return { tone: 'info', text: `Last: ${wText}${repText}. Beat one set by a rep.` }
}

// ── time of day ───────────────────────────────────────────────────────────
const hm = (s) => { const [h, m] = String(s || '0:0').split(':').map(Number); return h * 60 + (m || 0) }
export const fmtClock = (mins) => {
  const m = ((Math.round(mins) % 1440) + 1440) % 1440
  const h = Math.floor(m / 60), mm = m % 60
  return `${((h + 11) % 12) + 1}:${String(mm).padStart(2, '0')} ${h < 12 ? 'AM' : 'PM'}`
}

// Bedtime moves 15 min earlier per week from `bedtime_start` until it allows
// `target_sleep_hours` before `wake_time`.
export function bedtimeTarget(settings, week) {
  const wake = hm(settings.wake_time || '06:30')
  const sleepMins = (settings.target_sleep_hours || 8) * 60
  // Minutes before wake time, in (-1440, 0], so midnight doesn't matter.
  const rel = (t) => { let r = t - wake; while (r > 0) r -= 1440; while (r <= -1440) r += 1440; return r }
  const goalRel = -sleepMins
  const startRel = rel(hm(settings.bedtime_start || '23:30'))
  const stepRel = startRel - 15 * Math.max(0, week - 1)
  const finalRel = startRel <= goalRel ? startRel : Math.max(stepRel, goalRel)
  return {
    target: fmtClock(wake + finalRel),
    goal: fmtClock(wake + goalRel),
    wake: fmtClock(wake),
    reached: finalRel <= goalRel,
  }
}

// Meals that apply today, each with its time window.
export function mealsFor(plan, trainingDay) {
  return (plan?.diet?.meals || []).filter(m => !m.training_only || trainingDay)
}

// The post-training snack follows the workout, not the clock: it is "now" for
// 2 h after finishing (until ticked), and otherwise never the current meal.
export function currentMeal(meals, now, { finishedAt = null, eaten = {} } = {}) {
  const post = meals.find(m => m.training_only)
  // (The screen's clock ticks every 30 s, so allow it to lag the finish time a little.)
  const since = finishedAt ? now - new Date(finishedAt) : null
  if (post && since != null && !eaten[post.id] && since < 2 * 3600 * 1000 && since > -5 * 60 * 1000) return post
  const timed = meals.filter(m => !m.training_only)
  const h = now.getHours() + now.getMinutes() / 60
  return timed.find(m => h >= m.window[0] && h < m.window[1])
    || timed.find(m => h < m.window[0]) // next one coming up
    || null
}

// Short, prioritised list of what matters right now.
export function nudges({ now, plan, settings, week, session, workoutRow, daily, minutes, signals }) {
  const h = now.getHours() + now.getMinutes() / 60
  const out = []
  if (signals?.eatMore) out.push({ id: 'eatmore', icon: '!', text: `${signals.eatMore}: eat more — add a snack or a bigger portion at each meal.`, action: 'checkins' })
  if (signals?.painRepeat) out.push({ id: 'pain', icon: '!', text: `Pain logged ${signals.pains.length} times in 2 weeks. Get it checked before training it hard.`, action: 'checkins' })
  const trainingDay = isTrainingDay(session)
  const done = !!workoutRow?.completed
  const protein = daily?.protein_g || 0
  const [pLo] = plan?.diet?.protein || [90, 110]
  const meals = mealsFor(plan, trainingDay)
  const eaten = daily?.meals || {}
  const meal = currentMeal(meals, now, { finishedAt: workoutRow?.completed ? workoutRow.finished_at : null, eaten })

  if (h >= 5 && h < 12 && daily?.sleep_hours == null) out.push({ id: 'sleep', icon: '☾', text: 'Log last night\'s sleep.', action: 'sleep' })
  if (h >= 5 && h < 11 && signals?.weightDue) out.push({ id: 'weight', icon: '⚖', text: 'Weekly weigh-in: after the bathroom, before eating.', action: 'checkins' })
  const dow = now.getDay()
  if (signals && !signals.weeklyDone && (dow === 0 || (dow === 6 && h >= 17))) out.push({ id: 'weekly', icon: '✎', text: 'Weekly check-in: rate energy, hunger and strength.', action: 'checkins' })
  if (meal && !eaten[meal.id]) {
    const nowIn = meal.training_only || h >= meal.window[0]
    out.push({ id: 'meal', icon: '◐', text: `${nowIn ? 'Now' : 'Next'}: ${meal.label.toLowerCase()} — ${meal.short || meal.text}`, action: 'fuel' })
  }
  if (trainingDay && !done && h >= 12 && h < 21) {
    out.push({ id: 'train', icon: '▲', text: `${session.name} still to do (${minutesLabel(minutes)}).`, action: 'train' })
  }
  // Within 3 h of finishing a session: skin-friendly cleanup.
  const finished = workoutRow?.finished_at ? new Date(workoutRow.finished_at) : null
  if (done && finished && now - finished < 3 * 3600 * 1000) {
    out.push({ id: 'shower', icon: '◆', text: 'Shower, or rinse your face and change out of sweaty clothes. Wipe down the bench.' })
  }
  if (h >= 12 && h < 16) out.push({ id: 'caffeine', icon: '☕', text: 'No caffeine from here on.' })
  if (h >= 15 && protein < pLo * (h >= 19 ? 0.85 : 0.5)) {
    out.push({ id: 'protein', icon: '◒', text: `Protein at ${protein} g of ${pLo} g. Make the next meal protein-heavy.`, action: 'fuel' })
  }
  if (h >= 20 || h < 2) {
    const bt = bedtimeTarget(settings, Math.max(week, 1))
    if (!daily?.skin_pm) out.push({ id: 'skin', icon: '◌', text: 'Night skin care: cleanser, then moisturizer.', action: 'skin' })
    out.push({ id: 'bed', icon: '☾', text: `Bed by ${bt.target}. Phone out of bed.` })
  } else if (h >= 6 && h < 11 && !daily?.skin_am) {
    out.push({ id: 'skin', icon: '◌', text: 'Morning skin care: cleanser, moisturizer, SPF 30+.', action: 'skin' })
  }
  return out.slice(0, 4)
}

// ── check-ins ─────────────────────────────────────────────────────────────
// Defaults, so a plan without these settings still gets them.
export const CHECKIN_DEFAULTS = { weight_days: 7, photo_days: 28, height_days: 60, pain_window_days: 14 }

// A weekly check-in is "low" if any answer points at under-eating
// (the plan's rule: constantly tired, hungry or getting weaker → eat more).
const has = (v) => v != null && v !== ''
export const isLowWeek = (e) => !!e && ((has(e.energy) && Number(e.energy) <= 2) || (has(e.strength) && Number(e.strength) <= 2) || (has(e.hunger) && Number(e.hunger) >= 4))
export const weeklyComplete = (e) => !!e && has(e.energy) && has(e.hunger) && has(e.strength)

export function checkinSignals(dailyRows, now, cfg = {}) {
  const c = { ...CHECKIN_DEFAULTS, ...cfg }
  const today = ymd(now)
  const rows = Object.values(dailyRows).sort((a, b) => (a.date < b.date ? -1 : 1))
  const daysSince = (d) => (d ? differenceInCalendarDays(toDate(now), parseISO(d)) : null)
  const lastWith = (pred) => [...rows].reverse().find(pred) || null

  // Weekly check-ins: newest per Mon–Sun week.
  const weekOf = (d) => ymd(startOfWeek(parseISO(d), { weekStartsOn: 1 }))
  const byWeek = new Map()
  for (const r of rows) if (has(r.energy) || has(r.hunger) || has(r.strength)) byWeek.set(weekOf(r.date), r)
  const weeks = [...byWeek.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)) // newest first
  const thisWeek = weekOf(today)
  const weeklyDone = weeklyComplete(byWeek.get(thisWeek))
  let eatMore = null
  if (weeks.length >= 2) {
    const [[w1, e1], [w2, e2]] = weeks
    const consecutive = differenceInCalendarDays(parseISO(w1), parseISO(w2)) === 7
    const recent = differenceInCalendarDays(toDate(now), parseISO(w1)) < 14
    if (consecutive && recent && isLowWeek(e1) && isLowWeek(e2)) eatMore = 'Two low check-in weeks in a row'
  }

  // Weight: due weekly; flag a slow drop against 2–5 weeks earlier.
  const weights = rows.filter(r => r.weight != null && r.weight !== '')
  const lastW = weights[weights.length - 1] || null
  let weightDrop = null
  if (lastW) {
    const ref = weights.filter(r => {
      const d = differenceInCalendarDays(parseISO(lastW.date), parseISO(r.date))
      return d >= 14 && d <= 35
    })
    const refAvg = average(ref.map(r => r.weight))
    if (refAvg && Number(lastW.weight) < refAvg * 0.99) weightDrop = { from: Math.round(refAvg * 10) / 10, to: Number(lastW.weight) }
  }
  if (!eatMore && weightDrop) eatMore = 'Weight is drifting down'

  const lastPhotos = lastWith(r => r.photos)
  const lastHeight = lastWith(r => r.height != null && r.height !== '')
  const pains = rows.filter(r => r.pain && daysSince(r.date) <= c.pain_window_days)

  return {
    weeklyDone, weeks: weeks.map(([week, e]) => ({ week, ...e })), eatMore, weightDrop,
    lastWeight: lastW, weightDue: !lastW || daysSince(lastW.date) >= c.weight_days,
    lastPhotos, photosDue: !lastPhotos || daysSince(lastPhotos.date) >= c.photo_days,
    lastHeight, heightDue: !lastHeight || daysSince(lastHeight.date) >= c.height_days,
    pains, painRepeat: pains.length >= 2,
    cfg: c, daysSince,
  }
}

// ── week + progress helpers ───────────────────────────────────────────────
export function weekDays(today) {
  const start = startOfWeek(toDate(today), { weekStartsOn: 1 })
  return Array.from({ length: 7 }, (_, i) => addDays(start, i))
}

export function dayStatus(date, today, plan, settings, workoutsByDate) {
  const s = sessionFor(date, plan, settings)
  const ds = ymd(date)
  const row = workoutsByDate[ds]
  if (row?.completed) return { session: s, status: 'done' }
  if (!isTrainingDay(s)) return { session: s, status: 'rest' }
  if (ds === ymd(today)) return { session: s, status: 'today' }
  return { session: s, status: ds < ymd(today) ? 'missed' : 'upcoming' }
}

export function average(nums) {
  const v = nums.filter(n => n != null && !Number.isNaN(Number(n))).map(Number)
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null
}
