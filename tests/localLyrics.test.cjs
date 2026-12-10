const assert = require('node:assert/strict')
const test = require('node:test')
const { collectEmbeddedLyricCandidates } = require('../src/electron/localLyrics')

test('embedded lyrics stored as binary tag values are read from a Uint8Array', async () => {
  const lyrics = '[00:01.00]binary lyrics'
  const metadata = { native: { iTunes: [{ id: '----:com.apple.iTunes:LYRICS', value: new TextEncoder().encode(lyrics) }] }, common: {} }
  const candidates = await collectEmbeddedLyricCandidates('song.m4a', { parseMetadata: async () => metadata })
  assert.deepEqual(candidates.map(candidate => candidate.text), [lyrics])
})
