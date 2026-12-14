/** Runs docs/release/content-inventory.sql on an open connection and returns its rows by block name. Used by the tests that prove the report. */
const fs = require('node:fs'), path = require('node:path')
const { statements } = require('./migrations.cjs')

/** `inTransaction`: the caller already holds one (fixtures that are rolled back), so the file's own begin/rollback are skipped. */
async function runInventory(db, { inTransaction = false } = {}) {
  const out = {}
  for (const s of statements(fs.readFileSync(path.resolve(__dirname, '../../docs/release/content-inventory.sql'), 'utf8'))) {
    if (inTransaction && /^(begin|rollback|commit)\b/i.test(s.head)) continue
    for (const row of (await db.query(s.text)).rows ?? []) (out[row.block] ??= []).push(row)
  }
  return out
}
module.exports = { runInventory }
