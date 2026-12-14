/**
 * TEST-ONLY stand-in for the file-storage API on the local stack, which runs no Storage service. It keeps objects in memory, answers only the calls
 * Roadmap and its tests make (bucket list/create/empty/delete, object upload/list/remove, service key required) and forwards everything else to the
 * recorded loopback stack. It proves what the APPLICATION does with that API's answers; it proves nothing about Supabase Storage itself.
 *
 *   node scripts/storage-stub.cjs --dir=<stack dir> [--port=39180] [--faults=<json file>]
 * The faults file is read on every request: { "rules": [{ "match": "/path", "method": "DELETE", "status": 502 } | { "match": "/path", "method": "DELETE", "drop": true }] }.
 * "status" answers without forwarding; "drop" lets the upstream do the work and then loses its answer.
 *   then start the app with --proxy=http://127.0.0.1:39180 and run the test with NEXT_PUBLIC_SUPABASE_URL set to the same origin.
 */
const fs = require('node:fs'), path = require('node:path'), http = require('node:http')
const { parse } = require('dotenv')

function createStub({ upstream, serviceKey, faults }) {
  const buckets = new Map()   // name -> Set of object paths
  const rules = () => { try { return faults ? JSON.parse(fs.readFileSync(faults, 'utf8')).rules || [] : [] } catch { return [] } }
  return http.createServer((req, res) => {
    const url = new URL(req.url, 'http://stub'), p = url.pathname
    const reply = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.method === 'GET' && p === '/__prepplan_target') return reply(200, { role: 'private-disposable-proxy', targetOrigin: upstream.origin })
    const fault = rules().find(r => req.url.includes(r.match) && (!r.method || r.method === req.method))
    if (fault?.status) { req.resume(); return reply(fault.status, { message: 'harness fault' }) }
    if (!p.startsWith('/storage/v1/')) {
      const up = http.request({ host: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: { ...req.headers, host: upstream.host } }, r => { if (fault?.drop) { r.resume(); return r.on('end', () => res.destroy()) } res.writeHead(r.statusCode, r.headers); r.pipe(res) })
      up.on('error', e => reply(502, { error: e.message }))
      return req.pipe(up)
    }
    const chunks = []
    req.on('data', c => chunks.push(c)).on('end', () => {
      if (req.headers.authorization !== `Bearer ${serviceKey}`) return reply(403, { message: 'service key required' })
      const body = () => JSON.parse(Buffer.concat(chunks).toString() || '{}')
      const parts = p.slice('/storage/v1/'.length).split('/').map(decodeURIComponent)
      const missing = () => reply(404, { message: 'not found' })
      if (parts[0] === 'bucket') {
        const name = parts[1]
        if (req.method === 'GET' && !name) return reply(200, [...buckets.keys()].map(id => ({ id, name: id, public: false })))
        if (req.method === 'POST' && !name) { const b = body().name; if (buckets.has(b)) return reply(409, { message: 'exists' }); buckets.set(b, new Set()); return reply(200, { name: b }) }
        if (!buckets.has(name)) return missing()
        if (req.method === 'POST' && parts[2] === 'empty') { buckets.get(name).clear(); return reply(200, { message: 'emptied' }) }
        if (req.method === 'DELETE') { if (buckets.get(name).size) return reply(409, { message: 'bucket not empty' }); buckets.delete(name); return reply(200, { message: 'deleted' }) }
        return missing()
      }
      if (parts[0] !== 'object') return missing()
      if (req.method === 'POST' && parts[1] === 'list') {
        const files = buckets.get(parts[2]); if (!files) return missing()
        const { prefix = '', limit = 100, offset = 0 } = body(), root = prefix ? `${prefix.replace(/\/$/, '')}/` : ''
        const children = new Map()   // immediate children only: an object has an id, a folder has none
        for (const f of files) if (f.startsWith(root)) { const [head, ...rest] = f.slice(root.length).split('/'); children.set(head, rest.length ? null : f) }
        return reply(200, [...children].sort(([a], [b]) => a.localeCompare(b)).slice(offset, offset + limit).map(([name, id]) => ({ name, id })))
      }
      const files = buckets.get(parts[1]); if (!files) return missing()
      if (req.method === 'DELETE') { const gone = (body().prefixes || []).filter(f => files.delete(f)); return reply(200, gone.map(name => ({ name }))) }
      if (req.method === 'POST') { const key = parts.slice(2).join('/'); if (files.has(key)) return reply(409, { message: 'exists' }); files.add(key); return reply(200, { Id: key, Key: `${parts[1]}/${key}` }) }
      return missing()
    })
  })
}

if (require.main === module) {
  const arg = (n, d) => process.argv.find(a => a.startsWith(`--${n}=`))?.slice(n.length + 3) || d
  const env = parse(fs.readFileSync(path.join(path.resolve(arg('dir', '/tmp/claude-501/stack/run')), 'stack.env')))
  if (env.LOCAL_STACK !== '1' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(env.NEXT_PUBLIC_SUPABASE_URL)) throw Error('Not a local stack env file.')
  const port = Number(arg('port', '39180'))
  createStub({ upstream: new URL(env.NEXT_PUBLIC_SUPABASE_URL), serviceKey: env.SUPABASE_SERVICE_ROLE_KEY, faults: arg('faults') }).listen(port, '127.0.0.1', () => console.log(`storage stand-in on http://127.0.0.1:${port}`))
}
module.exports = { createStub }
