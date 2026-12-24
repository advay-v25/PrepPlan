/**
 * Three ways local work could reach a live system, each refused before anything is sent: test-account helpers against a project nobody named,
 * the maintenance database helper in local mode, and the repository's 15-minute reminder schedule.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { assertSafeTarget, createSession, createStudent } from './lib/e2eSession'

const hosted = 'https://liveprojectref.supabase.co'
assert.doesNotThrow(() => assertSafeTarget('http://127.0.0.1:5000', {}))
assert.doesNotThrow(() => assertSafeTarget('http://localhost:5000', { LOCAL_STACK: '1' }))
assert.throws(() => assertSafeTarget(hosted, {}), /Refusing/, 'a hosted project nobody named')
assert.throws(() => assertSafeTarget(hosted, { E2E_ALLOW_TARGET: 'otherref' }), /Refusing/)
assert.throws(() => assertSafeTarget(hosted, { E2E_ALLOW_TARGET: 'liveprojectref', LOCAL_STACK: '1' }), /Refusing/, 'local mode never reaches a hosted project')
assert.doesNotThrow(() => assertSafeTarget(hosted, { E2E_ALLOW_TARGET: 'liveprojectref' }))
assert.doesNotThrow(() => assertSafeTarget(hosted, { E2E_CONFIRMED_DISPOSABLE_PROJECT_REF: 'liveprojectref' }))

// The helpers themselves stop before their first request: this admin client records any call it receives.
let calls = 0
const admin = { supabaseUrl: hosted, auth: { admin: new Proxy({}, { get: () => () => { calls++; return Promise.resolve({ data: {}, error: null }) } }) } } as any
assert.throws(() => createSession(admin, 'x@example.com'), /Refusing/)
void assert.rejects(createStudent(admin, 'x'), /Refusing/).then(() => assert.equal(calls, 0, 'nothing was sent'))

// db.cjs in local mode refuses a hosted database before it makes a client.
const run = (env: Record<string, string>) => execFileSync(process.execPath, ['-e', "require('./scripts/db.cjs').connect(); console.log('made')"], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { NODE_ENV: 'test', PATH: process.env.PATH!, E2E_ENV_FILE: '/dev/null', ...env } })
assert.throws(() => run({ LOCAL_STACK: '1', NEXT_PUBLIC_SUPABASE_URL: hosted, SUPABASE_DB_PASSWORD: 'x' }), /loopback/)
assert.match(run({ LOCAL_STACK: '1', NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_DB_HOST: '127.0.0.1', SUPABASE_DB_PASSWORD: 'x' }), /made/)

// The reminder schedule posts to the live site only when the owner has switched it on, so landing this repository cannot start sending.
const workflow = fs.readFileSync('.github/workflows/reminders-cron.yml', 'utf8')
assert.match(workflow, /^\s{4}if: vars\.REMINDERS_ENABLED == 'true'$/m, 'the sending job is gated on the repository variable')
assert.ok(!/REMINDERS_ENABLED/.test(fs.readFileSync('.github/workflows/keep-staging-warm.yml', 'utf8')), 'the staging warm-up is separate')

console.log('release fences: ok')
