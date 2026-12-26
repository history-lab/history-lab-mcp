import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { sanitizeArgs, buildRows, hashIp, MAX_ROWS_PER_REQUEST, REJECTED_BEFORE_HANDLER } from '../src/worker/telemetry.js'
import type { RequestMeta } from '../src/worker/telemetry.js'
import type { ToolCallInfo } from '../src/mcp/server.js'

const meta: RequestMeta = {
  ts: '2026-12-11T10:20:30.000Z',
  userAgent: 'claude-code/2.0 ' + 'x'.repeat(200),
  country: 'US',
  protocolHeader: '2025-06-18',
  ipHash: 'abcdef0123456789',
  logQueryText: false,
}

function call(tool: string, overrides: Partial<ToolCallInfo> = {}): ToolCallInfo {
  return { tool, args: {}, ok: true, error: null, durationMs: 42, resultChars: 1000, ...overrides }
}

// ---------- sanitizeArgs ----------

test('sanitizeArgs removes free-text fields and keeps structured ones', () => {
  const out = sanitizeArgs({
    query: 'Cuban missile crisis blockade',
    corpus: 'cia',
    limit: 10,
    date_from: '1962-01-01',
    classification: 'secret',
    include_body: false,
  })
  assert.deepEqual(JSON.parse(out!), {
    query_len: 29,
    corpus: 'cia',
    limit: 10,
    date_from: '1962-01-01',
    classification: 'secret',
    include_body: false,
  })
})

test('sanitizeArgs removes name and title even when short', () => {
  assert.deepEqual(JSON.parse(sanitizeArgs({ name: 'Castro', title: 'Memo' })!), { name_len: 6, title_len: 4 })
})

test('sanitizeArgs removes any string longer than 64 chars', () => {
  const long = 'a'.repeat(65)
  const ok64 = 'b'.repeat(64)
  assert.deepEqual(JSON.parse(sanitizeArgs({ from: long, doc_id: ok64 })!), { from_len: 65, doc_id: ok64 })
})

test('sanitizeArgs reduces a query array to total length and count', () => {
  assert.deepEqual(JSON.parse(sanitizeArgs({ query: ['nuclear test', 'test ban'], limit: 5 })!), {
    query_len: 20,
    query_count: 2,
    limit: 5,
  })
})

test('sanitizeArgs returns null for empty or missing arguments', () => {
  assert.equal(sanitizeArgs({}), null)
  assert.equal(sanitizeArgs(undefined), null)
  assert.equal(sanitizeArgs('query'), null)
  assert.equal(sanitizeArgs([1, 2]), null)
})

test('sanitizeArgs keeps only the size of nested objects', () => {
  assert.deepEqual(JSON.parse(sanitizeArgs({ filter: { q: 'secret text' } })!), { filter_len: 19 })
})

test('sanitizeArgs keeps only the size when the result is too long', () => {
  const manyKeys = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`key${i}`, i]))
  const longKey = { ['k'.repeat(5000)]: 1 }
  const longList = { ids: Array.from({ length: 500 }, () => 'short') }
  for (const args of [manyKeys, longKey, longList]) {
    const out = sanitizeArgs(args)!
    assert.ok(out.length <= 1000)
    assert.deepEqual(JSON.parse(out), { args_meta_len: JSON.stringify(args).length })
  }
})

// ---------- buildRows ----------

test('buildRows: initialize records client info and protocol version from params', () => {
  const rows = buildRows(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.0.1' } } },
    meta,
    [],
  )
  assert.equal(rows.length, 1)
  const r = rows[0]
  assert.equal(r.rpc_method, 'initialize')
  assert.equal(r.client_name, 'claude-code')
  assert.equal(r.client_version, '2.0.1')
  assert.equal(r.protocol_version, '2025-03-26')
  assert.equal(r.day, '2026-12-11')
  assert.equal(r.ts, meta.ts)
  assert.equal(r.user_agent!.length, 150)
  assert.equal(r.country, 'US')
  assert.equal(r.ip_hash, 'abcdef0123456789')
  assert.equal(r.tool, null)
  assert.equal(r.ok, null)
})

test('buildRows: tools/call merges the handler outcome', () => {
  const rows = buildRows(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'corpus_search', arguments: { query: 'Berlin wall', corpus: 'cables' } } },
    meta,
    [call('corpus_search', { ok: false, error: 'Corpus API error (502)' + ' detail'.repeat(50), durationMs: 812, resultChars: 30 })],
  )
  const r = rows[0]
  assert.equal(r.tool, 'corpus_search')
  assert.equal(r.ok, 0)
  assert.ok(r.error!.startsWith('Corpus API error (502)'))
  assert.equal(r.error!.length, 200)
  assert.equal(r.duration_ms, 812)
  assert.equal(r.result_chars, 30)
  assert.deepEqual(JSON.parse(r.args_meta!), { query_len: 11, corpus: 'cables' })
  assert.equal(r.query_text, null)
  assert.equal(r.protocol_version, '2025-06-18')
})

test('buildRows: successful tools/call has ok=1 and no error', () => {
  const [r] = buildRows({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_corpora', arguments: {} } }, meta, [call('list_corpora')])
  assert.equal(r.ok, 1)
  assert.equal(r.error, null)
  assert.equal(r.duration_ms, 42)
  assert.equal(r.result_chars, 1000)
  assert.equal(r.args_meta, null)
})

test('buildRows: tools/call with no handler report is recorded as rejected', () => {
  const [r] = buildRows({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browse_topics', arguments: { corpus: 'nope' } } }, meta, [])
  assert.equal(r.ok, 0)
  assert.equal(r.error, REJECTED_BEFORE_HANDLER)
  assert.equal(r.duration_ms, null)
})

test('buildRows: query_text only when logQueryText is on', () => {
  const body = { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'vector_search', arguments: { query: ['a', 'b'] } } }
  assert.equal(buildRows(body, meta, [call('vector_search')])[0].query_text, null)
  assert.equal(buildRows(body, { ...meta, logQueryText: true }, [call('vector_search')])[0].query_text, '["a","b"]')
  const long = { ...body, params: { name: 'vector_search', arguments: { query: 'q'.repeat(600) } } }
  assert.equal(buildRows(long, { ...meta, logQueryText: true }, [])[0].query_text!.length, 500)
})

test('buildRows: a batch gives one row per message and matches calls by tool name', () => {
  const rows = buildRows(
    [
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'entity_lookup', arguments: { query: 'Castro' } } },
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'list_corpora' } },
      { jsonrpc: '2.0', id: 8, result: {} }, // a client response: skipped
      { jsonrpc: '2.0', id: 9, method: 'ping' },
    ],
    meta,
    // Completion order differs from message order
    [call('list_corpora', { durationMs: 5 }), call('entity_lookup', { durationMs: 99 })],
  )
  assert.deepEqual(rows.map(r => r.rpc_method), ['notifications/initialized', 'tools/call', 'tools/call', 'ping'])
  assert.equal(rows[1].tool, 'entity_lookup')
  assert.equal(rows[1].duration_ms, 99)
  assert.equal(rows[2].tool, 'list_corpora')
  assert.equal(rows[2].duration_ms, 5)
  assert.equal(rows[3].ok, null)
})

test('buildRows: values chosen by the client are cut to 100 chars', () => {
  const long = 'z'.repeat(5000)
  const [init, tool, other] = buildRows(
    [
      { method: 'initialize', params: { protocolVersion: long, clientInfo: { name: long, version: long } } },
      { method: 'tools/call', params: { name: long } },
      { method: long },
    ],
    { ...meta, protocolHeader: long },
    [],
  )
  const kept = [
    init.client_name, init.client_version, init.protocol_version,
    tool.tool, tool.protocol_version, other.rpc_method,
  ]
  for (const value of kept) assert.equal(value, 'z'.repeat(100))
})

test('buildRows: one request writes at most MAX_ROWS_PER_REQUEST rows', () => {
  const batch = Array.from({ length: MAX_ROWS_PER_REQUEST + 10 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' }))
  assert.equal(buildRows(batch, meta, []).length, MAX_ROWS_PER_REQUEST)
  assert.equal(buildRows(batch.slice(0, MAX_ROWS_PER_REQUEST), meta, []).length, MAX_ROWS_PER_REQUEST)
})

test('buildRows: non-message bodies give no rows', () => {
  assert.deepEqual(buildRows(null, meta, []), [])
  assert.deepEqual(buildRows('x', meta, []), [])
  assert.deepEqual(buildRows([], meta, []), [])
})

// ---------- hashIp ----------

test('hashIp matches HMAC-SHA256 truncated to 16 hex chars', async () => {
  const expected = createHmac('sha256', 'salt-1').update('203.0.113.7').digest('hex').slice(0, 16)
  assert.equal(await hashIp('203.0.113.7', 'salt-1'), expected)
  assert.match(expected, /^[0-9a-f]{16}$/)
})

test('hashIp depends on the salt and never returns the raw IP', async () => {
  const a = await hashIp('203.0.113.7', 'salt-1')
  const b = await hashIp('203.0.113.7', 'salt-2')
  assert.notEqual(a, b)
  assert.ok(!a!.includes('203'))
})

test('hashIp returns null without an IP or a salt', async () => {
  assert.equal(await hashIp(null, 'salt'), null)
  assert.equal(await hashIp('203.0.113.7', undefined), null)
  assert.equal(await hashIp('203.0.113.7', ''), null)
})
