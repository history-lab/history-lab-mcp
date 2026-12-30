import { test } from 'node:test'
import assert from 'node:assert/strict'
import { VectorClient } from '../src/core/vector-client.js'
import { loadConfig } from '../src/core/config.js'
import { formatVectorResults } from '../src/core/formatters.js'

const complete = {
  document_id: 'file-1',
  best_score: 0.8,
  chunks: [{ id: 'file-1_0', text: 'Bundy memo text', score: 0.8, metadata: {} }],
  file_info: {
    id: 'file-1', name: 'one.txt', size: 10, type: 'text/plain', r2Key: 'a/b/one.txt',
    metadata: { doc_id: 'one', title: 'Bundy memo', corpus: 'frus', date: '1962-08-30' },
  },
}

function searchReturning(documents: unknown[]) {
  const vectorFetch = (async () => Response.json({ status: 'success', documents })) as typeof fetch
  return new VectorClient(loadConfig({ vectorFetch })).search({ query: 'Cuba' })
}

test('search keeps a result without file_info, and the results around it', async () => {
  const noFileInfo = {
    document_id: 'file-2',
    best_score: 0.7,
    chunks: [{ id: 'file-2_0', text: 'Carter memo text', score: 0.7, metadata: { doc_id: 'frus1961-63v10d397', authored_year_month_day: 19620829 } }],
  }
  const results = await searchReturning([complete, noFileInfo])

  assert.deepEqual(results.map(r => r.documentId), ['file-1', 'file-2'])
  assert.equal(results[0].fileInfo.r2Key, 'a/b/one.txt')
  assert.deepEqual(results[1].fileInfo, {
    id: 'file-2', name: 'frus1961-63v10d397', size: 0, r2Key: '',
    metadata: { doc_id: 'frus1961-63v10d397', date: '1962-08-29' },
  })

  const out = formatVectorResults(results)
  assert.match(out, /Document key: `a\/b\/one\.txt`/)
  assert.match(out, /### frus1961-63v10d397/)
  assert.match(out, /1962-08-29/)
  assert.match(out, /Carter memo text/)
  assert.match(out, /Document key: missing from this response/)
})

test('search falls back to the document id when the chunks say nothing either', async () => {
  const [r] = await searchReturning([{ document_id: 'file-3', best_score: 0.5, chunks: [] }])
  assert.deepEqual(r.fileInfo, { id: 'file-3', name: 'file-3', size: 0, r2Key: '', metadata: {} })
  assert.match(formatVectorResults([r]), /### file-3/)
})
