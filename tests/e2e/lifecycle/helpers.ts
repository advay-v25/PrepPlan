import { expect, type Page } from '@playwright/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import os from 'node:os'
import { acquireBankLock, releaseBankLock } from '../../../scripts/lib/bankLock'
import { shiftStudentTimeline } from '../../../scripts/lib/timeFixture'
import { todayInZone } from '../../../src/lib/planning/studyWeek'

// Disposable project by default. Any other project needs BOTH the exact ref and the same ref repeated as an explicit opt-in.
export const TARGET = process.env.E2E_TARGET || 'mnlezctdqkdfgvmipmcj'
// The isolated local stack (scripts/local-stack.cjs): loopback Postgres + Auth + PostgREST, created for this run and deleted after. Never a hosted project.
export const LOCAL = process.env.E2E_SUITE === 'local-stack' && process.env.LOCAL_STACK === '1'
export const TARGET_HOST = LOCAL ? '127.0.0.1' : `${TARGET}.supabase.co`
if (!LOCAL && TARGET !== 'mnlezctdqkdfgvmipmcj' && process.env.E2E_ALLOW_TARGET !== TARGET) throw new Error('Refusing to run fixtures against a non-disposable project without E2E_ALLOW_TARGET set to its exact ref.')
export const RUN = `lb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`
export const J = { 'Content-Type': 'application/json' }
export const admin = (): SupabaseClient => {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  if (!url || (LOCAL ? !/^http:\/\/127\.0\.0\.1:\d+$/.test(new URL(url).origin) : new URL(url).origin !== `https://${TARGET}.supabase.co`)) {
    throw new Error('Browser fixtures require the configured fixture project.')
  }
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('Configure a server key for the disposable Supabase project.')
  return createClient(url, key, { auth: { persistSession: false } })
}
export const addDays = (d: string, n: number) => new Date(new Date(`${d}T12:00:00Z`).getTime() + n * 86_400_000).toISOString().slice(0, 10)
export const wd = (d: string) => new Date(`${d}T12:00:00Z`).getUTCDay()

export type Rec = { step: string; status: 'pass' | 'fail'; detail?: string; how: 'browser' | 'endpoint-supplement' }
/** Every step is recorded with HOW it was driven. A failing step is recorded and rethrown, so a serial run stops at the first real failure. */
export function recorder() {
  const rows: Rec[] = []
  const run = async (how: Rec['how'], step: string, fn: () => Promise<void>) => {
    try { await fn(); rows.push({ step, status: 'pass', how }) } catch (e) {
      const detail = String((e as Error).message)
        .replace(/\b(cookie|set-cookie|authorization|apikey):[^\r\n]*/gi, '$1: [redacted]')
        .replace(/([?&](?:token_hash|code|access_token|refresh_token)=)[^&#\s"'<>]+/gi, '$1[redacted]')
        .slice(0, 600)
      rows.push({ step, status: 'fail', how, detail })
      throw e
    }
  }
  return { rows, browser: (s: string, fn: () => Promise<void>) => run('browser', s, fn), api: (s: string, fn: () => Promise<void>) => run('endpoint-supplement', s, fn) }
}

/** Sign the browser in as the student through the same magic-link confirmation the app uses. */
const watched = new WeakSet<object>()
const safeRoute = (url: string) => url.replace(/([?&#](?:token_hash|token|code|access_token|refresh_token)=)[^&#]*/g, '$1[redacted]')
/**
 * Records every hydration error in full, whichever journey it happens in: route, viewport, time zones and the whole message (which names the element
 * that differed). It changes no assertion; it only keeps the evidence an intermittent mismatch would otherwise lose.
 */
export function captureHydration(page: Page, file = process.env.HYDRATION_CAPTURE_FILE || 'docs/evidence/hydration-captures.jsonl') {
  const context = page.context()
  if (watched.has(context)) return
  watched.add(context)
  const record = async (at: Page | null, text: string) => {
    if (!/hydrat|did(?:n't| not) match|#418|#423|#425/i.test(text)) return
    const browserZone = await at?.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone).catch(() => null)
    fs.appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), url: at ? safeRoute(at.url()) : null, viewport: at?.viewportSize() ?? null, browserTimezone: browserZone ?? null, runnerTimezone: Intl.DateTimeFormat().resolvedOptions().timeZone, fixtureStudentTimezone: 'Europe/London unless the journey sets another', error: text })}\n`)
  }
  context.on('console', m => { if (m.type() === 'error') void record(m.page(), m.text()) })
  context.on('weberror', e => void record(e.page(), `${e.error().message}\n${e.error().stack ?? ''}`))
}

export async function login(page: Page, db: SupabaseClient, email: string, next = '/app') {
  captureHydration(page)
  const { data, error } = await db.auth.admin.generateLink({ type: 'magiclink', email })
  if (error) throw new Error(error.message)
  await page.goto(`/auth/verify#${new URLSearchParams({ token_hash: data.properties.hashed_token, type: 'magiclink', next })}`)
  await page.getByRole('button', { name: 'Confirm sign-in', exact: true }).click()
  await page.waitForURL(url => url.pathname === new URL(next, url).pathname)
  await page.waitForLoadState('load')
  expect(new URL(page.url()).pathname, 'Magic-link login must reach its requested destination before the journey starts').toBe(new URL(next, page.url()).pathname)
  const sessionCookies = (await page.context().cookies()).filter(c => /^sb-.*-auth-token(?:\.\d+)?$/.test(c.name))
  expect(sessionCookies.length, 'Magic-link login must install a browser session cookie').toBeGreaterThan(0)
  expect(sessionCookies.every(cookie => cookie.httpOnly && cookie.sameSite === 'Lax'), 'Each session cookie is server-only and scoped to same-site requests').toBe(true)
}

/** Fixture bank through the existing guarded command, for the readings the planner actually placed. Test-only; never real inventory. */
/**
 * Fixture questions (ids `fxb-…`) that this run does not own (a killed earlier run, a database test that keeps its bank) change what "no questions" and "no fresh
 * questions" mean, and fail a later spec with an unrelated symptom. Call while holding the bank lock; it releases the lock and says what it found.
 */
export async function assertNoForeignBank() {
  const { count } = await admin().from('assessment_items').select('id', { count: 'exact', head: true }).like('id', 'fxb-%').throwOnError()
  if (count) { releaseBankLock(); throw new Error(`${count} fixture-bank questions (ids fxb-…) already exist that this run does not own. Remove them with the bank's own destroy command (or use a fresh stack) before running; otherwise "empty bank" and "no fresh questions" cases test the wrong thing.`) }
}
/** The lock and the guarantee that no other bank is present: the state an "empty bank" case needs. */
export async function acquireEmptyBank() { await acquireBankLock(); await assertNoForeignBank() }
export async function makeBank(readings: string[]) {
  await acquireEmptyBank()
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-b-')), 'bank.json')
  try { execFileSync('node', LOCAL ? ['scripts/local-stack.cjs', 'bank', 'create', `--dir=${process.env.LOCAL_STACK_DIR}`, `--out=${file}`, `--readings=${readings.join(',')}`, '--per-outcome=10', '--variants=2'] : ['scripts/fixture-bank.cjs', 'create', `--confirm-target=${TARGET}`, `--out=${file}`, `--readings=${readings.join(',')}`, '--per-outcome=10', '--variants=2'], { stdio: 'inherit' }) }
  catch (e) { if (fs.existsSync(file)) destroyBank(file); else releaseBankLock(); throw e }   // a half-created bank is removed by its recorded ids, never left behind
  return { file, record: JSON.parse(fs.readFileSync(file, 'utf8')) as { tag: string; items: string[]; families: string[] } }
}
export function destroyBank(file: string) { try { execFileSync('node', LOCAL ? ['scripts/local-stack.cjs', 'bank', 'destroy', `--dir=${process.env.LOCAL_STACK_DIR}`, `--file=${file}`] : ['scripts/fixture-bank.cjs', 'destroy', `--confirm-target=${TARGET}`, `--file=${file}`], { stdio: 'inherit' }) } finally { releaseBankLock() } }

/** The fixture-bank command line for the selected target: the local stack, or the guarded hosted-fixture command. */
export const bankCli = (sub: 'create' | 'destroy', args: string[]) => LOCAL
  ? ['scripts/local-stack.cjs', 'bank', sub, `--dir=${process.env.LOCAL_STACK_DIR}`, ...args]
  : ['scripts/fixture-bank.cjs', sub, `--confirm-target=${TARGET}`, ...args]

/**
 * Waits until the current document has loaded and has had no request open for half a second, ignoring Next's speculative route prefetches, and names what
 * is still open if that never happens. Use instead of Playwright's `networkidle` on pages full of links: a prefetch cancelled before it is sent, and a
 * read still open when the page is replaced, can be reported as started and never as finished or failed, so `networkidle` waits for them forever (the
 * intermittent timeouts of 29 and 30 Nov 2026; the server answers the same requests in milliseconds). Call before the page navigates; call the returned function wherever the page should go quiet.
 */
export function idleWatch(page: Page) {
  const open = new Map<object, string>()
  let last = performance.now()
  const done = (r: object) => { if (open.delete(r)) last = performance.now() }
  page.on('request', r => {
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) open.clear()   // what the replaced document still had open is never reported either
    if (r.headers()['next-router-prefetch']) return
    open.set(r, `${r.method()} ${safeRoute(r.url())}`); last = performance.now()
  })
  page.on('requestfinished', done); page.on('requestfailed', done)
  return async (timeout = 45_000) => {
    await page.waitForLoadState('load')
    const until = performance.now() + timeout
    last = performance.now()
    while (open.size || performance.now() - last < 500) {
      if (performance.now() > until) throw new Error(`${page.url()} was not quiet after ${timeout} ms. Still open: ${[...open.values()].join(' | ') || 'nothing (requests kept starting)'}`)
      await page.waitForTimeout(100)
    }
  }
}

/** No horizontal overflow, no console/page errors collected by the caller. */
export async function noHorizontalOverflow(page: Page) {
  // Compare with the CONFIGURED viewport and the document's client width: on mobile emulation innerWidth expands to fit overflowing content and hides the failure.
  const vp = page.viewportSize()!.width
  const w = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, body: document.body.scrollWidth }))
  expect(Math.max(w.scroll, w.body), `horizontal overflow on ${page.url()} (viewport ${vp}, client ${w.client})`).toBeLessThanOrEqual(vp + 1)
  expect(w.client, `document client width exceeds the configured viewport on ${page.url()}`).toBeLessThanOrEqual(vp + 1)
}

/** The class log chooses an actual class (its own identity), not a bare date: pick the enabled class on that day that is not yet logged (a logged class is for continuing). */
export async function chooseClassDay(page: Page, date: string) {
  const select = page.getByLabel('Class', { exact: true })
  const label = await select.locator('option:not([disabled])', { hasText: date, hasNotText: /already logged|saved, in progress/ }).first().innerText()
  await select.selectOption({ label })
}

/**
 * Removes an owned student at the end of a journey. An account that setup already removed is not a failure, and a real cleanup problem is reported
 * as a SOFT failure: it is shown beside whatever failed first and can never replace it.
 */
export async function removeStudent(db: SupabaseClient, id: string) {
  const { error } = await db.auth.admin.deleteUser(id)
  expect.soft(error && !/not found/i.test(error.message) ? error.message : null, `cleanup of owned student ${id}`).toBeNull()
}

/**
 * A first week can start after today (a self-study student onboarded on their paper day). A journey that works inside an open week, and whose behaviour
 * needs that week to END today, moves this owned student's recorded dates back one whole week. When the week already covers today, nothing moves.
 */
export async function openThisWeek(userId: string, owned: string[], zone = 'Europe/London') {
  const week = (await admin().from('planning_cycles').select('starts_at_local').eq('user_id', userId).eq('status', 'active').single().throwOnError()).data!
  return String(week.starts_at_local) > todayInZone(zone) ? shiftStudentTimeline(userId, 1, owned) : null
}
/**
 * The same paper-day student, for a journey that works today AND plans into later days of the open week: the accepted week begins today. Only the owned
 * student's week boundary changes; its tasks keep their dates. Returns the dates it set, or null when the week already covers today.
 */
export async function startThisWeekToday(userId: string, zone = 'Europe/London') {
  const today = todayInZone(zone)
  const moved = (await admin().from('planning_cycles').update({ starts_at_local: today }).eq('user_id', userId).eq('status', 'active').gt('starts_at_local', today).select('starts_at_local, ends_at_local').throwOnError()).data!
  return moved[0] ?? null
}
/** An open week that has already run past a Sunday today would be followed by a week holding only the paper day. It closes today instead, so the next week is whole. */
export async function closeOpenWeekTodayIfSunday(userId: string, zone = 'Europe/London') {
  const today = todayInZone(zone)
  if (wd(today) !== 0) return
  await admin().from('planning_cycles').update({ ends_at_local: today }).eq('user_id', userId).eq('status', 'active').lt('ends_at_local', today).throwOnError()
}

/** Save a setup edit as a student does: "Save", then confirm the preview when the change would affect accepted days. Resolves once `done` is visible or reached. */
export async function saveSetup(page: import('@playwright/test').Page, done: () => Promise<unknown>) {
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  const confirm = page.getByRole('button', { name: 'Save changes', exact: true })
  const finished = done().then(() => 'done' as const)
  if (await Promise.race([finished, confirm.waitFor().then(() => 'confirm' as const).catch(() => finished)]) === 'confirm') await confirm.click()
  await finished
}
