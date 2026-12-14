/** Pure: the final stretch links accepted work where it exists and the existing proposal flow where new work is needed. */
import { finalStretch, examPhase } from '../src/lib/exam/finalStretch'
let passed = 0, failed = 0
const check = (n: string, ok: boolean, d = '') => { ok ? (passed++, console.log(`  ✓ ${n}`)) : (failed++, console.log(`  ✗ ${n}${d ? ` — ${d}` : ''}`)) }
const day = (n: number, ...gaps: [number, number][]) => ({ date: `2026-11-${String(n).padStart(2, '0')}`, week: 1, gaps: gaps.map(([start, end]) => ({ start, end })) })
const time = (week: ReturnType<typeof day>[], all = week) => ({ week, all, maxSitting: 60, estimates: { debrief: 45, followUp: 60 } })
const roomy = time([day(2, [600, 900]), day(3, [600, 900]), day(4, [600, 900])])
const base = { phase: 'final_preparation' as const, daysToExam: 30, free: roomy, reviewBeforeExam: true, pastExamWork: 0, openRepairs: 0, revisionNext: [], rehearsal: null, debriefHref: null, externalMockSoon: null, psm: 'unknown' as const }
const withRepair = { ...base, openRepairs: 3 }
console.log('\nFinal stretch → Calendar work\n')
let p = finalStretch({ ...withRepair, repair: { task: { href: '/app/calendar?task=t1', date: '2026-11-06', title: 'Repair: X' }, proposalHref: null } })!
check('an accepted repair task is linked, not duplicated', p.items.find(i => i.kind === 'fix')?.status === 'on_calendar' && p.items.find(i => i.kind === 'fix')?.href === '/app/calendar?task=t1')
p = finalStretch({ ...withRepair, repair: { task: null, proposalHref: '/app/tests/abc/result#proposal-h' } })!
check('open repairs with no accepted task go through the existing follow-up proposal (nothing is added silently)', p.items.find(i => i.kind === 'fix')?.status === 'proposal' && /proposal-h/.test(p.items.find(i => i.kind === 'fix')!.href))
p = finalStretch({ ...base, revisionNext: [{ name: 'Reading A', href: '/app/curriculum/x/a', why: 'stale', task: { href: '/app/calendar?task=r1', date: '2026-11-07' } }, { name: 'Reading B', href: '/app/curriculum/x/b', why: 'stale', task: null }] , phase: 'final_week', daysToExam: 5 })!
const m = p.items.filter(i => i.kind === 'maintenance')
check('revision already accepted is linked; revision not yet planned goes to the next weekly review proposal', m[0].status === 'on_calendar' && m[0].href.includes('task=r1') && m[1].status === 'proposal' && m[1].href === '/app/review-week')
check('with no repair and no revision the stretch is still actionable (a selected check, logistics)', (() => { const x = finalStretch({ ...base, phase: 'final_week', daysToExam: 4 })!; return x.items.some(i => i.kind === 'check') && x.items.some(i => i.kind === 'logistics') })())
check('after the exam date it asks; it never assumes the exam was sat', examPhase({ today: '2026-11-10', examDate: '2026-11-09', satOn: null }).phase === 'awaiting_status' && examPhase({ today: '2026-11-10', examDate: '2026-11-09', satOn: '2026-11-09' }).phase === 'sat')
const final = { ...withRepair, phase: 'final_week' as const, daysToExam: 3, revisionNext: [{ name: 'Reading A', href: '/app/curriculum/x/a', why: 'stale', task: null }], repair: { task: null, proposalHref: '/app/tests/abc/result#proposal-h' } }
const kinds = (x: ReturnType<typeof finalStretch>) => x!.items.map(i => i.kind)
let q = finalStretch({ ...final, free: time([day(2, [600, 645])]) })!
check('one free 45 minutes holds the repair; the revision that no longer fits waits with the reason', kinds(q).includes('fix') && !kinds(q).includes('maintenance') && q.waits.some(w => w.title.includes('Reading A') && /free/.test(w.reason)))
q = finalStretch({ ...final, free: time([day(2, [600, 620], [700, 720]), day(3, [600, 620])]) })!
check('scattered minutes that add up to the total are not a free stretch: both wait', !kinds(q).includes('fix') && !kinds(q).includes('maintenance'))
q = finalStretch({ ...final, free: time([]) })!
check('with no free time the honest note says so, and logistics stay', /no free study time/.test(q.note) && kinds(q).every(k => k === 'logistics'))
q = finalStretch({ ...final, free: time([]), repair: { task: { href: '/app/calendar?task=t', date: '2026-11-02', title: 'Repair' }, proposalHref: null } })!
check('an accepted repair already holds its time, so it stays', kinds(q).includes('fix'))
q = finalStretch({ ...final, free: time([]), rehearsal: { appointmentId: 'a', date: '2026-11-02', href: '/app/calendar', reserved: false }, externalMockSoon: { title: 'My mock on 2026-11-03', date: '2026-11-03', href: '/app/calendar' } })!
check('booked mocks stay visible three days out, even with no free time and a full list', q.items.some(i => i.key === 'rehearsal') && q.items.some(i => i.key === 'external') && !q.waits.some(w => /rehearsal/i.test(w.title)))
const sessions = (all: ReturnType<typeof day>[]) => finalStretch({ ...base, free: time(all.slice(0, 1), all) })!
check('a new rehearsal needs both sessions on one day and later room to debrief', kinds(sessions([day(2, [540, 840]), day(3, [600, 720])])).includes('rehearsal'))
check('one session of room, or no room afterwards, proposes no rehearsal and says why', [[day(2, [540, 700]), day(3, [600, 720])], [day(2, [540, 840])]].every(a => { const x = sessions(a); return !kinds(x).includes('rehearsal') && x.waits.some(w => /rehearsal/.test(w.title)) }))
q = finalStretch({ ...final, reviewBeforeExam: false, pastExamWork: 2 })!
check('no review before the exam: revision points to Calendar; sessions dated after the exam are named', q.items.find(i => i.kind === 'maintenance')?.href === '/app/calendar' && q.waits.some(w => w.title.startsWith('2 sessions')))
console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0)
