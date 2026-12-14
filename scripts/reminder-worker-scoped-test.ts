/**
 * The REAL reminder rules and claim guards (processClaimedReminders / syncReminders), exercised on ONE throwaway student's own jobs.
 * The global claim RPC is not used (it would claim every user's due jobs); this test claims its own rows exactly the way the RPC does (status sending + lease),
 * then runs the service. The transport is a controlled fake: no email is sent. Requires no server.
 */
import { createClient } from '@supabase/supabase-js'
import * as dotenv from 'dotenv'; dotenv.config({ path: '.env.local', quiet: true } as any)
import { createStudent, makeCheck } from './lib/e2eSession'
import { processClaimedReminders, syncReminders, savePrefs, loadPrefs, UncertainDelivery, reviewIsReady, type Transport } from '../src/lib/reminders/service'

const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
const { check, finish } = makeCheck()
const owned: string[] = []
const sent: string[] = []
const transport = (mode: 'ok' | 'reject' | 'uncertain' = 'ok'): Transport => ({ async send(m) { if (mode === 'reject') throw new Error('provider rejected (422)'); if (mode === 'uncertain') throw new UncertainDelivery('timeout after send'); sent.push(m.idempotencyKey); return { id: 'fake-1' } } })
const NOON = new Date('2026-11-17T12:00:00Z')   // 12:00 London in November
const NIGHT = new Date('2026-11-17T23:30:00Z')

;(async () => {
  try {
    const st = await createStudent(admin, 'rw', { onboard: true, register: id => owned.push(id) })
    const uid = st.id
    const tz = (await admin.from('profiles').select('timezone').eq('id', uid).single()).data!.timezone as string
    const appt = async (date: string) => (await admin.from('mock_appointments').insert({ user_id: uid, kind: 'provider_mock', planned_date: date, status: 'planned' }).select('id').single()).data!.id as string
    // claim exactly as claim_reminder_jobs does, for this student only
    const setPrefs = async (p: Record<string, unknown>) => { const r = await admin.from('reminder_prefs').update(p).eq('user_id', uid); if (r.error) throw r.error }
    const claim = async (id: string, leaseSeconds = 120) => (await admin.from('reminder_jobs').update({ status: 'sending', attempts: 1, lease_until: new Date(Date.now() + leaseSeconds * 1000).toISOString() }).eq('id', id).eq('status', 'pending').select('*').single()).data
    const job = async (kind: string, ref: string, key: string) => {
      const r = await admin.from('reminder_jobs').insert({ user_id: uid, kind, ref_id: ref, job_key: key, send_at: new Date(NOON.getTime() - 60_000).toISOString(), link: '/app/calendar', status: 'pending' }).select('id').single()
      if (!r.error) return r.data.id as string
      const ex = (await admin.from('reminder_jobs').update({ status: 'pending', cancelled_reason: null, lease_until: null }).eq('job_key', key).select('id').single()).data!   // the sync may already have created it
      return ex.id as string
    }
    const status = async (id: string) => (await admin.from('reminder_jobs').select('status, cancelled_reason, attempts, last_error').eq('id', id).single()).data!
    const run = async (id: string, now: Date, mode: 'ok' | 'reject' | 'uncertain' = 'ok') => processClaimedReminders(transport(mode), [await claim(id)], now)
    await savePrefs(uid, { assessmentReminders: true, weeklyReviewReminders: true, quietStart: '21:00', quietEnd: '08:00' })

    console.log('Mock reminders')
    const d = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)   // inside the two-day scheduling window
    const far = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10)
    let a = await appt(d); let j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    check('a planned mock, opted in, outside quiet hours: sent once with the job key as the idempotency key', (await run(j, NOON)).sent === 1 && sent.includes(`assessment_upcoming:${a}:${d}`) && (await status(j)).status === 'sent')
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    check('inside quiet hours (21:00–08:00 wraps midnight) it is held until they end, not sent', (await run(j, NIGHT)).later === 1 && (await status(j)).status === 'pending')
    const held = (await admin.from('reminder_jobs').select('send_at').eq('id', j).single()).data!.send_at as string
    check('and rescheduled to 08:00 local the next morning', new Date(held).toISOString() === '2026-11-18T08:00:00.000Z' || /T08:00:00\.000Z$/.test(new Date(held).toISOString()), held)
    await savePrefs(uid, { quietStart: '10:00', quietEnd: '10:00' })
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    check('equal start and end means no quiet period under the current policy: sent even at night', (await run(j, NIGHT)).sent === 1)
    await savePrefs(uid, { quietStart: '21:00', quietEnd: '08:00' })
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    await setPrefs({ quiet_start: '11:00', quiet_end: '13:00' })   // changed elsewhere after the job was created, before any sync
    check('quiet hours changed AFTER the job was created are honoured at send time (12:00 is now quiet)', (await run(j, NOON)).later === 1)
    await setPrefs({ quiet_start: '21:00', quiet_end: '08:00' })
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    await admin.from('mock_appointments').update({ planned_date: far }).eq('id', a)
    check('a mock moved to another date cancels the old-date job (no_longer_relevant)', (await run(j, NOON)).cancelled === 1 && (await status(j)).cancelled_reason === 'no_longer_relevant')
    await admin.from('mock_appointments').update({ planned_date: d }).eq('id', a)
    await syncReminders(uid)
    check('moved BACK to its original date, the same-key job is revived (not left cancelled) and then sends once', (await status(j)).status === 'pending' && (await run(j, NOON)).sent === 1)
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    await admin.from('mock_appointments').update({ status: 'cancelled' }).eq('id', a)
    check('a cancelled mock sends nothing', (await run(j, NOON)).cancelled === 1)
    // The worker was down past the mock: the appointment is still marked planned on its date, but "coming up" would now be false.
    const gone2 = '2026-11-16'
    a = await appt(gone2); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${gone2}`)
    const beforeLate = sent.length
    check('a reminder claimed after the mock\u2019s date is cancelled, never sent as upcoming', (await run(j, NOON)).cancelled === 1 && sent.length === beforeLate && (await status(j)).cancelled_reason === 'no_longer_relevant', JSON.stringify(await status(j)))
    a = await appt('2026-11-17'); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:2026-11-17`)
    check('on the day itself it still sends (the evening-before time was missed, the mock is still ahead of the day\u2019s end)', (await run(j, NOON)).sent === 1)

    console.log('\nPreferences, exam, review')
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    await setPrefs({ assessment_reminders: false })
    check('opt-out before send cancels (opted_out)', (await run(j, NOON)).cancelled === 1 && (await status(j)).cancelled_reason === 'opted_out')
    await setPrefs({ assessment_reminders: true })
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    await admin.from('exam_completion').upsert({ user_id: uid, sat_on: '2026-11-16' })
    const before = sent.length
    check('after "I sat the exam" nothing is sent (exam_complete)', (await run(j, NOON)).cancelled === 1 && sent.length === before)
    await admin.from('exam_completion').delete().eq('user_id', uid)
    const cyc = (await admin.from('planning_cycles').select('id, ends_at_local').eq('user_id', uid).eq('status', 'active').single()).data!
    j = await job('weekly_review_ready', cyc.id as string, `weekly_review_ready:${cyc.id}:${cyc.ends_at_local}`)
    check('a weekly-review reminder whose cycle is still ACTIVE but whose review gate is not ready is cancelled, not sent', await (async () => { const t = await run(j, new Date()); const st2 = await status(j); return t.cancelled === 1 && st2.cancelled_reason === 'no_longer_relevant' })(), JSON.stringify(await status(j)))
    check('reviewIsReady: only a ready gate for that same cycle counts', !reviewIsReady(null, 'c') && !reviewIsReady({ status: 'active', cycle: { id: 'c' }, gate: { kind: 'not_ready' } } as any, 'c') && reviewIsReady({ status: 'active', cycle: { id: 'c' }, gate: { kind: 'paper_scored' } } as any, 'c') && !reviewIsReady({ status: 'active', cycle: { id: 'other' }, gate: { kind: 'paper_scored' } } as any, 'c'))

    console.log('\nDelivery outcomes and claims')
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    const rej = await run(j, NOON, 'reject'); const sr = await status(j)
    check('a known provider rejection is a failure that returns to pending with the error recorded', rej.failed === 1 && sr.status === 'pending' && /rejected/.test(sr.last_error ?? ''))
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    const un = await run(j, NOON, 'uncertain')
    check('an uncertain delivery is recorded as uncertain', un.uncertain === 1 && (await status(j)).status === 'uncertain')
    const again = await claim(j)
    check('and an uncertain job is never claimed or re-sent automatically', again === null)
    // PROVIDER ACCEPTED, THEN THE RECORD IS LOST: the transport succeeds, but while it is in flight the job row stops being the 'uncertain' dispatch marker
    // (a concurrent writer / failed persistence). The worker must NOT turn the job back into something re-sendable, and must report it as uncertain.
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    const sentBefore = sent.length
    const during = await status(j); void during
    const lossy: Transport = { async send(m) { sent.push(m.idempotencyKey); await admin.from('reminder_jobs').update({ status: 'cancelled', cancelled_reason: 'concurrent' }).eq('id', j); return { id: 'prov-1' } } }
    const lost = await processClaimedReminders(lossy, [await claim(j)], NOON)
    check('provider accepted but the outcome could not be recorded: counted as uncertain, never as a retryable failure', lost.uncertain === 1 && lost.failed === 0 && sent.length === sentBefore + 1)
    check('and a later claim never picks it up, so it cannot be sent again', (await claim(j)) === null && (await status(j)).status !== 'pending')
    // the dispatch marker itself: while the provider call is in flight the job is already NOT claimable, and a crash there leaves it visibly uncertain ("dispatching").
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    let inFlight: { status: string; last_error: string | null } | null = null, claimable: unknown = 'unset'
    const peek: Transport = { async send(m) { sent.push(m.idempotencyKey); inFlight = await status(j); claimable = await claim(j); throw new UncertainDelivery('timeout after the request left') } }
    await processClaimedReminders(peek, [await claim(j)], NOON)
    check('during the provider call the job is a durable "dispatching" marker that no other worker can claim', inFlight!.status === 'uncertain' && inFlight!.last_error === 'dispatching' && claimable === null, JSON.stringify(inFlight))
    check('a timeout after acceptance ends uncertain with the not-retried message', (await status(j)).status === 'uncertain' && /not retried/.test((await status(j)).last_error ?? ''))
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    const claimA = await claim(j, 1)                       // worker A, lease about to expire
    await new Promise(r => setTimeout(r, 1500))
    await admin.from('reminder_jobs').update({ lease_until: new Date(Date.now() + 120_000).toISOString() }).eq('id', j)   // worker B re-claimed after expiry (new lease)
    const late = await processClaimedReminders(transport(), [claimA], NOON)
    check('a late worker whose lease was replaced cannot overwrite the newer claim (lostClaim, status unchanged)', late.lostClaim >= 1 && late.sent === 0 && (await status(j)).status === 'sending')
    const before2 = sent.length
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    const c1 = await claim(j), c2 = await claim(j)
    check('two workers cannot both claim one pending job', !!c1 && c2 === null)
    await processClaimedReminders(transport(), [c1], NOON)
    check('exactly one send happened for that job', sent.length === before2 + 1)

    console.log('\nPaging and concurrent claims (the real claim command; local stack only, since it claims every due job)')
    if (process.env.LOCAL_STACK === '1' && /^http:\/\/127\.0\.0\.1:/.test(process.env.NEXT_PUBLIC_SUPABASE_URL!)) {
      const mine = new Set((await admin.from('reminder_jobs').insert(Array.from({ length: 60 }, (_, i) => ({ user_id: uid, kind: 'weekly_review_ready', ref_id: a, job_key: `paging:${uid}:${i}`, send_at: new Date(Date.now() - 60_000).toISOString(), link: '/app/review-week' }))).select('id').throwOnError()).data!.map(x => x.id as string))
      const claimPage = async () => ((await admin.rpc('claim_reminder_jobs', { p_limit: 25, p_lease_seconds: 600 }).throwOnError()).data as { id: string }[]).map(x => x.id)
      const pages = await Promise.all([claimPage(), claimPage()])
      for (let page = await claimPage(); page.length; page = await claimPage()) pages.push(page)
      const claimed = pages.flat().filter(id => mine.has(id))
      check('sixty due jobs are claimed in pages of at most 25, concurrently, each exactly once', pages.every(p => p.length <= 25) && claimed.length === 60 && new Set(claimed).size === 60, JSON.stringify(pages.map(p => p.length)))
      await admin.from('reminder_jobs').delete().in('id', [...mine]).throwOnError()

      // A worker that stops before dispatch on every attempt: the job is closed as failed, once, and never claimed again.
      const stranded = async (key: string, attempts: number, leaseMs: number) => (await admin.from('reminder_jobs').insert({ user_id: uid, kind: 'weekly_review_ready', ref_id: a, job_key: `${key}:${uid}`, send_at: new Date(Date.now() - 60_000).toISOString(), link: '/app/review-week', status: 'sending', attempts, lease_until: new Date(Date.now() + leaseMs).toISOString() }).select('id').single().throwOnError()).data!.id as string
      const spent = await stranded('spent', 3, -1000), twice = await stranded('twice', 2, -1000), working = await stranded('working', 3, 600_000)
      const swept = await claimPage()
      const dead = await status(spent)
      check('three abandoned attempts end as failed with the reason, not left sending and not claimed', dead.status === 'failed' && dead.attempts === 3 && /nothing was sent/.test(dead.last_error ?? '') && !swept.includes(spent), JSON.stringify(dead))
      check('an abandoned job with an attempt left is claimed again; a live third attempt is untouched', swept.includes(twice) && (await status(twice)).attempts === 3 && !swept.includes(working) && (await status(working)).status === 'sending')
      check('a failed job is not revived by a later sweep', !(await claimPage()).includes(spent) && (await status(spent)).status === 'failed')
      await admin.from('reminder_jobs').delete().in('id', [spent, twice, working]).throwOnError()
    } else console.log('  - skipped outside the local stack')

    console.log('\nPreference writes')
    const r = await savePrefs(uid, { weeklyReviewReminders: false, quietStart: '22:15' })
    check('a patch writes only its fields and returns the saved row with sync state', r.prefs?.weeklyReviewReminders === false && r.prefs?.quietStart === '22:15' && r.prefs?.assessmentReminders === true && r.sync === 'ok')
    let bad = false; try { await savePrefs(uid, { quietEnd: '7am' }) } catch { bad = true }
    check('an invalid time is rejected and nothing changes', bad && (await loadPrefs(uid)).quietEnd === '08:00')

    console.log('\nSaved, but the follow-up fails (the real service, one dependency made to fail)')
    const realFetch = globalThis.fetch
    const failing = async <T>(match: (url: string, method: string) => boolean, work: () => Promise<T>) => {
      globalThis.fetch = ((input: any, init?: RequestInit) => match(String(input?.url ?? input), init?.method ?? 'GET') ? Promise.resolve(Response.json({ message: 'injected' }, { status: 500 })) : realFetch(input, init)) as typeof fetch
      try { return await work() } finally { globalThis.fetch = realFetch }
    }
    const unreadable = await failing(url => url.includes('/mock_appointments'), () => savePrefs(uid, { assessmentReminders: true, quietStart: '19:45' }))
    check('an unreadable source after the save: the choice is saved and the follow-up reports unknown', unreadable.sync === 'unknown' && (await loadPrefs(uid)).quietStart === '19:45', JSON.stringify(unreadable))
    await appt(d)
    const unwritable = await failing((url, method) => url.includes('/reminder_jobs') && method !== 'GET', () => savePrefs(uid, { quietStart: '19:30' }))
    check('a failed job write after the save: the choice is saved and the follow-up reports pending', unwritable.sync === 'pending' && (await loadPrefs(uid)).quietStart === '19:30', JSON.stringify(unwritable))
    check('the next ordinary reconcile completes the follow-up', (await syncReminders(uid)).unknown === false)
    const [one, two] = await Promise.all([savePrefs(uid, { weeklyReviewReminders: true }), savePrefs(uid, { quietEnd: '07:15' })])
    const both = await loadPrefs(uid)
    check('two tabs changing different choices at once keep both', both.weeklyReviewReminders === true && both.quietEnd === '07:15' && !!one.prefs && !!two.prefs, JSON.stringify(both))
    await setPrefs({ quiet_end: '08:00' })

    console.log('\nSat, then a new sitting explicitly activated')
    await savePrefs(uid, { assessmentReminders: true, quietStart: '10:00', quietEnd: '10:00' })
    await admin.from('reminder_jobs').delete().eq('user_id', uid).throwOnError()
    await admin.from('mock_appointments').delete().eq('user_id', uid).throwOnError()
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
    const soon = day(1), onExam = day(2), newExam = onExam
    const mock = async (date: string) => { const id = await appt(date); return { id, date, key: `assessment_upcoming:${id}:${date}` } }
    const resumes = await mock(soon), atSend = await mock(soon), afterExam = await mock(onExam), delivered = await mock(soon), maybe = await mock(soon)
    await syncReminders(uid)
    const row = async (m: { key: string }) => (await admin.from('reminder_jobs').select('id, status, cancelled_reason, send_at').eq('job_key', m.key).single().throwOnError()).data!
    const count = (m: { key: string }) => sent.filter(k => k === m.key).length
    await run((await row(delivered)).id as string, new Date())
    await run((await row(maybe)).id as string, new Date(), 'uncertain')
    const rpc = async (args: Record<string, unknown>) => { const r = (await admin.rpc('record_exam_status', { p_user: uid, ...args }).throwOnError()).data as { ok: boolean }; if (!r.ok) throw new Error(JSON.stringify(r)) }
    const sit = () => rpc({ p_action: 'sat', p_sat_on: day(-1), p_today: day(0) })
    const claimedAtSit = await claim((await row(atSend)).id as string)   // held by a worker when the sitting is recorded
    await sit()
    await processClaimedReminders(transport(), [claimedAtSit], new Date())
    await syncReminders(uid)
    check('recording the sitting suppresses waiting reminders, whether the sync or the send found it', (await row(resumes)).status === 'cancelled' && (await row(afterExam)).status === 'cancelled' && (await row(atSend)).cancelled_reason === 'exam_complete', JSON.stringify([await row(resumes), await row(atSend)]))
    await rpc({ p_action: 'follow_up', p_retake_note: 'again' })
    await admin.from('profiles').update({ exam_date: newExam }).eq('id', uid).throwOnError()
    await syncReminders(uid)
    check('a new date alone resumes nothing: the sitting has not been activated', (await row(resumes)).status === 'cancelled' && (await row(atSend)).status === 'cancelled')
    await savePrefs(uid, { assessmentReminders: false })
    await rpc({ p_action: 'activate_retake', p_today: day(0) })
    await syncReminders(uid)
    check('activated but opted out: stays suppressed', (await row(resumes)).status === 'cancelled' && (await row(atSend)).status === 'cancelled')
    // quiet hours covering the present moment: resumed, but held until they end
    const nowLocal = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())
    const plus = (mins: number) => { const [h, m] = nowLocal.split(':').map(Number), t = (h * 60 + m + mins + 1440) % 1440; return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}` }
    await savePrefs(uid, { assessmentReminders: true, quietStart: plus(-60), quietEnd: plus(60) })
    const held2 = await row(resumes), sentBeforeQuiet = sent.length
    check('after activation and opting in, a mock before the new exam resumes (both ways of suppression)', held2.status === 'pending' && (await row(atSend)).status === 'pending', JSON.stringify([held2, await row(atSend)]))
    const quietRun = await run(held2.id as string, new Date())
    check('inside quiet hours the resumed reminder is held, not sent', quietRun.later === 1 && sent.length === sentBeforeQuiet && new Date((await row(resumes)).send_at as string).getTime() > Date.now(), JSON.stringify(quietRun))
    await savePrefs(uid, { quietStart: '10:00', quietEnd: '10:00' })
    await run((await row(resumes)).id as string, new Date()); await run((await row(atSend)).id as string, new Date())
    check('then each resumed reminder is sent once', count(resumes) === 1 && count(atSend) === 1 && (await row(resumes)).status === 'sent')
    check('a mock on or after the new exam date stays suppressed', (await row(afterExam)).status === 'cancelled' && count(afterExam) === 0, JSON.stringify(await row(afterExam)))
    await syncReminders(uid)
    check('a reminder already sent is not sent again', (await row(delivered)).status === 'sent' && count(delivered) === 1 && (await claim((await row(delivered)).id as string)) === null)
    check('a possibly delivered reminder is not sent again', (await row(maybe)).status === 'uncertain' && count(maybe) === 0 && (await claim((await row(maybe)).id as string)) === null)
    // a reminder still waiting from before the activation, whose exam then moves on top of it, is refused at send time and not revived
    await admin.from('reminder_jobs').update({ status: 'pending', cancelled_reason: null }).eq('job_key', afterExam.key).throwOnError()
    const stopped = await run((await row(afterExam)).id as string, new Date())
    await syncReminders(uid)
    check('the same rule holds at send time for a reminder carried over from the earlier sitting', stopped.cancelled === 1 && count(afterExam) === 0 && (await row(afterExam)).status === 'cancelled', JSON.stringify(await row(afterExam)))
    await sit(); await syncReminders(uid)
    await rpc({ p_action: 'undo' }); await syncReminders(uid)
    check('sitting again and undoing it never re-sends', count(resumes) === 1 && (await row(resumes)).status === 'sent' && (await row(maybe)).status === 'uncertain')
    const gonePast = day(-5), old = await appt(gonePast); await syncReminders(uid)
    check('a mock of the earlier sitting whose date has passed creates no reminder', ((await admin.from('reminder_jobs').select('id').eq('ref_id', old).throwOnError()).data ?? []).length === 0)

    console.log('\nAccount deletion before send')
    a = await appt(d); j = await job('assessment_upcoming', a, `assessment_upcoming:${a}:${d}`)
    const claimed = await claim(j)
    await admin.auth.admin.deleteUser(uid); owned.splice(0)
    const gone = await processClaimedReminders(transport(), [claimed], NOON)
    check('a job claimed before the account was deleted sends nothing', gone.sent === 0 && !sent.includes(`assessment_upcoming:${a}:${d}`))
  } finally {
    for (const id of owned.splice(0)) { const r = await admin.auth.admin.deleteUser(id); if (r.error) console.error('CLEANUP FAILED', r.error.message) }
  }
  finish()
})().catch(async e => { console.error('Crashed:', e); for (const id of owned.splice(0)) await admin.auth.admin.deleteUser(id).catch(() => {}); process.exit(1) })
