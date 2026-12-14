/**
 * "What would saving this change?" for a completed student: the preview writes NOTHING, and saving the same payload then reports exactly that effect.
 *   E2E_BASE_URL=http://localhost:3150 npx tsx scripts/setup-preview-http-test.ts
 */
import { createClient } from '@supabase/supabase-js'
import * as dotenv from 'dotenv'; dotenv.config({ path: '.env.local', quiet: true } as any)
import { createStudent, preflightServer, makeCheck, classLedPersona } from './lib/e2eSession'
import { addDays, todayInZone } from '../src/lib/planning/studyWeek'

const admin = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!, { auth: { persistSession: false } })
const { check, finish } = makeCheck()
const owned: string[] = []
const ver = async (id: string) => Number((await admin.from('profiles').select('onboarding_context_version').eq('id', id).single()).data!.onboarding_context_version)
const TABLES = ['availability_windows', 'calendar_commitments', 'commitment_exceptions', 'mock_appointments', 'plan_blocks', 'planning_cycles', 'user_topic_exposure', 'user_module_state', 'user_entry_uncertainty']
/** Every row a setup command can touch, for one student. Two equal fingerprints mean nothing was written. */
const fingerprint = async (id: string) => {
  const out: Record<string, unknown> = { profile: (await admin.from('profiles').select('*').eq('id', id).single().throwOnError()).data }
  for (const t of TABLES) out[t] = ((await admin.from(t).select('*').eq('user_id', id).throwOnError()).data ?? []).map(r => JSON.stringify(r)).sort()
  return JSON.stringify(out)
}
const win = (weekday: number, a: string, b: string) => ({ weekday, startTime: a, endTime: b })
const week = (windows: unknown[], max: number) => ({ availabilityMode: 'windows', windows, commitments: [], maxSessionMinutes: max })
const everyDay = (a: string, b: string) => [0, 1, 2, 3, 4, 5, 6].map(d => win(d, a, b))

;(async () => {
  await preflightServer()
  try {
    const A = await createStudent(admin, 'pv', { onboard: true, register: id => owned.push(id) })
    const open = (await admin.from('plan_blocks').select('title, local_date, duration_minutes').eq('user_id', A.id).is('cancelled_at', null).eq('execution', 'not_started').gte('local_date', todayInZone('Europe/London')).throwOnError()).data!
    check('fixture: the student has accepted open sessions ahead', open.length > 0, String(open.length))

    /** Preview, prove nothing moved, save the same payload, and compare the two reports. */
    const previewThenSave = async (label: string, who: typeof A, step: string, payload: Record<string, unknown>) => {
      const body = { ...payload, expectedVersion: await ver(who.id) }
      const before = await fingerprint(who.id)
      const p = await who.s.post(`/api/onboarding/${step}`, { ...body, preview: true })
      check(`${label}: preview answers`, p.status === 200 && p.body?.ok === true && p.body.impact !== undefined && p.body.version === undefined, JSON.stringify(p.body).slice(0, 300))
      check(`${label}: preview wrote nothing (rows and setup version identical)`, (await fingerprint(who.id)) === before)
      const s = await who.s.post(`/api/onboarding/${step}`, body)
      check(`${label}: saving the previewed payload reports exactly the previewed effect`, s.body?.ok === true && JSON.stringify(s.body.impact) === JSON.stringify(p.body.impact), `${JSON.stringify(p.body.impact)}\n   saved ${JSON.stringify(s.body?.impact)}`.slice(0, 900))
      return p.body.impact
    }

    console.log('Study times and sitting limit')
    const shrunk = await previewThenSave('shorter week and lower sitting limit', A, 'week', week(everyDay('22:00', '22:20'), 20))
    check('the shortfall is named: less time, the crowded days with their sessions, and the sessions over the new limit', shrunk.capacityDeltaMinutes <= 0 && shrunk.overflowDays.length > 0 && shrunk.overflowDays.every((d: any) => d.sessions.length > 0) && shrunk.overSitting?.limit === 20 && shrunk.overSitting.sessions.length === open.filter(r => Number(r.duration_minutes) > 20).length, JSON.stringify(shrunk).slice(0, 600))
    const grown = await previewThenSave('longer week', A, 'week', week(everyDay('06:00', '09:00'), 90))
    check('more room is reported as more time, with no session over a raised limit', grown.capacityDeltaMinutes > 0 && grown.overSitting === null, JSON.stringify(grown).slice(0, 300))

    console.log('\nRoute, position, mock and timezone')
    const soon = addDays(todayInZone('Europe/London'), 1)
    const wd = new Date(`${soon}T12:00:00Z`).getUTCDay()
    const routed = await previewThenSave('adding a class series', A, 'route', { prepMode: 'instructor_led', classPattern: 'fixed', recurringClasses: [{ label: 'Evening class', weekdays: [wd], startTime: '06:00', endTime: '09:00' }] })
    check('a class over study time is reported as less time, and the accepted week keeps its dates', routed.capacityDeltaMinutes < 0 && routed.cycleChanged === false, JSON.stringify(routed).slice(0, 300))
    const topic = (await admin.from('topics').select('id').order('default_sequence').limit(1).single().throwOnError()).data!.id as string
    await previewThenSave('position with a booked mock and extra context', A, 'position', { stage: 'first_pass_underway', topicExposure: { [topic]: 'recent' }, mock: { date: addDays(todayInZone('Europe/London'), 2), kind: 'provider_mock', startTime: '07:00', durationMinutes: 90 }, revisionCompleted: false })
    const windows = (await admin.from('exam_windows').select('id, window_opens').eq('year', 2027).order('window_opens').throwOnError()).data!
    await previewThenSave('exam sitting and timezone', A, 'exam', { examWindowId: windows[1].id, registered: true, examDate: `${String(windows[1].window_opens).slice(0, 7)}-20`, timezone: 'Asia/Kolkata' })

    console.log('\nRefusals write nothing and read like the save\'s')
    const v = await ver(A.id), fp = await fingerprint(A.id)
    const stale = await A.s.post('/api/onboarding/week', { ...week(everyDay('06:00', '07:00'), 45), expectedVersion: v - 1, preview: true })
    check('a stale editor is told at preview time (409 setup_changed)', stale.status === 409 && stale.body.code === 'setup_changed' && stale.body.currentVersion === v, JSON.stringify(stale.body))
    const noVersion = await A.s.post('/api/onboarding/week', { ...week(everyDay('06:00', '07:00'), 45), preview: true })
    check('a preview without a version is refused like a save', noVersion.status === 400 && noVersion.body.code === 'version_required', JSON.stringify(noVersion.body))
    const bad = { examWindowId: windows[1].id, registered: true, examDate: '2031-01-01', timezone: 'Europe/London', expectedVersion: v }
    const badPreview = await A.s.post('/api/onboarding/exam', { ...bad, preview: true }), badSave = await A.s.post('/api/onboarding/exam', bad)
    check('an invalid answer is refused with the same field message as the save', badPreview.status === 400 && badSave.status === 400 && badPreview.body.message === badSave.body.message, JSON.stringify([badPreview.body, badSave.body]))
    check('after three refusals nothing changed', (await fingerprint(A.id)) === fp)
    const race = await Promise.all([A.s.post('/api/onboarding/week', { ...week(everyDay('06:00', '07:00'), 45), expectedVersion: v, preview: true }), A.s.post('/api/onboarding/week', { ...week(everyDay('18:00', '20:00'), 45), expectedVersion: v })])
    check('a preview racing a save: the save commits once; the preview answers, is stale, or says unavailable, never 500', race[1].body?.ok === true && (await ver(A.id)) === v + 1 && [200, 409, 503].includes(race[0].status), JSON.stringify([race[0].status, race[1].status]))

    console.log('\nClasses finished and undo')
    const persona = await classLedPersona(admin)
    const C = await createStudent(admin, 'pvc', { onboard: true, onboarding: persona.options, register: id => owned.push(id) })
    for (const done of [true, false]) {
      const label = done ? 'mark classes finished' : 'undo classes finished'
      const f0 = await fingerprint(C.id)
      const p = await C.s.post('/api/profile/classes-completed', { done, preview: true })
      check(`${label}: preview answers and writes nothing`, p.status === 200 && p.body.ok === true && 'impact' in p.body && (await fingerprint(C.id)) === f0, JSON.stringify(p.body).slice(0, 300))
      const s = await C.s.post('/api/profile/classes-completed', { done })
      check(`${label}: the command then commits`, s.body?.ok === true && (await fingerprint(C.id)) !== f0, JSON.stringify(s.body))
    }
    await C.s.post('/api/profile/classes-completed', { done: true })
    const clash = addDays(todayInZone('Europe/London'), 1)
    const tuesday = [1, 2, 3, 4, 5, 6, 7].map(n => addDays(clash, n)).find(d => new Date(`${d}T12:00:00Z`).getUTCDay() === 2)!
    await admin.from('mock_appointments').insert({ user_id: C.id, planned_date: tuesday, status: 'planned', kind: 'provider_mock', label: 'Clash mock' }).throwOnError()
    const f1 = await fingerprint(C.id)
    const conflict = await C.s.post('/api/profile/classes-completed', { done: false, preview: true })
    check('an undo that would land on a booked mock is refused at preview time, writing nothing', conflict.status === 409 && conflict.body.code === 'UNDO_CONFLICT' && (await fingerprint(C.id)) === f1, JSON.stringify(conflict.body).slice(0, 300))

    console.log('\nWho can preview')
    const N = await createStudent(admin, 'pvn', { register: id => owned.push(id) })
    const f2 = await fingerprint(N.id)
    const first = await N.s.post('/api/onboarding/week', { ...week(everyDay('18:00', '20:00'), 45), preview: true })
    check('first-time setup has nothing accepted to affect: no impact, nothing written', first.status === 200 && first.body.impact === null && (await fingerprint(N.id)) === f2, JSON.stringify(first.body))
    const anon = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, { auth: { persistSession: false } })
    const args = { p_user: A.id, p_step: 'week', p_args: {}, p_expected: 1 }
    const asAnon = await anon.rpc('preview_setup_change', args)
    const link = await admin.auth.admin.generateLink({ type: 'magiclink', email: N.email })
    const signedIn = await anon.auth.verifyOtp({ type: 'magiclink', token_hash: link.data.properties!.hashed_token })
    check('fixture: the student signed in to the database API', !signedIn.error && !!signedIn.data.session, signedIn.error?.message)
    const asStudent = await anon.rpc('preview_setup_change', args)
    check('neither an anonymous caller nor a signed-in student can run the database preview directly', !!asAnon.error && !!asStudent.error && asAnon.data === null && asStudent.data === null, `${asAnon.error?.code} ${asStudent.error?.code}`)
  } finally {
    for (const id of owned.splice(0)) { const r = await admin.auth.admin.deleteUser(id); if (r.error) console.error('CLEANUP FAILED', id, r.error.message) }
  }
  finish()
})().catch(async e => { console.error('Crashed:', e); for (const id of owned.splice(0)) await admin.auth.admin.deleteUser(id).catch(() => {}); process.exit(1) })
