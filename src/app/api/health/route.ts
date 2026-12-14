import { NextResponse } from 'next/server'
import { createAdminClient } from '../../../lib/supabase/admin'
import { SUPPORT_EMAIL } from '../../../lib/support'
import { cleanEnv, hasBearer } from '../../../lib/auth/securityServer'
import { boundedStage } from '../../../lib/ops/requestBudget'

export const dynamic = 'force-dynamic'

/** The public probe performs no remote operations. Readiness is for the deployment monitor. */
export async function GET(request: Request) {
  const url = new URL(request.url)
  if (url.searchParams.get('ready') !== '1') {
    return NextResponse.json({ ok: true }, { headers: { 'Cache-Control': 'no-store' } })
  }
  if (!hasBearer(request, process.env.HEALTHCHECK_SECRET)) {
    return NextResponse.json({ ok: false, error: 'Unauthorized' }, { status: 401, headers: { 'Cache-Control': 'no-store' } })
  }
  const started = Date.now()
  const out: Record<string, unknown> = { revision: process.env.RELEASE_REVISION ?? 'unset', time: new Date().toISOString() }
  let ok = true
  let servableQuestions: number | null = null
  try {
    const admin = createAdminClient()
    const [{ data: latest, error }, { data: adm, error: admissionError }, { count, error: contentError }] = await boundedStage('readiness', 4000, () => Promise.all([
      admin.from('schema_migrations').select('version').order('version', { ascending: false }).limit(1),
      admin.from('beta_settings').select('value').eq('key', 'admission').maybeSingle(),
      admin.from('student_eligible_items').select('id', { count: 'exact', head: true }),
    ]))
    if (error || admissionError || contentError) throw error ?? admissionError ?? contentError
    servableQuestions = count ?? 0
    out.database = 'ok'; out.databaseOrigin = new URL(cleanEnv(process.env.NEXT_PUBLIC_SUPABASE_URL)).origin
    out.schemaVersion = latest?.[0]?.version ?? null; out.admission = adm?.value ?? 'unknown'
    // A release states what it expects; anything else is not ready. "unchecked" says the expectation was not set, which is not the same as correct.
    const expect = (value: unknown, expected: string | undefined) => !expected ? 'unchecked' : value === expected ? 'ok' : 'mismatch'
    out.schema = expect(out.schemaVersion, process.env.EXPECTED_SCHEMA_VERSION); out.admissionCheck = expect(out.admission, process.env.EXPECTED_ADMISSION)
    if (out.schema === 'mismatch' || out.admissionCheck === 'mismatch') ok = false
  } catch { out.database = 'unreachable'; ok = false }
  out.config = { supportContact: !!SUPPORT_EMAIL, emailProvider: !!(process.env.RESEND_API_KEY && process.env.RESEND_FROM_EMAIL), reminderWorker: !!process.env.CRON_SECRET, siteUrl: !!process.env.NEXT_PUBLIC_SITE_URL, coachModel: !!process.env.NVIDIA_API_KEY, servableQuestions }
  out.ms = Date.now() - started
  return NextResponse.json({ ok, ...out }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
}
