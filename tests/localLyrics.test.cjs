const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { collectEmbeddedLyricCandidates, loadLocalLyricPayload } = require('../src/electron/localLyrics')

test('embedded lyrics stored as binary tag values are read from a Uint8Array', async () => {
  const lyrics = '[00:01.00]binary lyrics'
  const value = new TextEncoder().encode(`!${lyrics}!`).subarray(1, -1)
  const metadata = { native: { asf: [{ id: 'LRC', value }] } }
  const candidates = await collectEmbeddedLyricCandidates('song.wma', { parseMetadata: async () => metadata })
  assert.deepEqual(candidates.map(candidate => candidate.text), [lyrics])
})

test('ASF accepts text and binary lyrics with an empty description before the length', async () => {
  const id = 'WM/Lyrics_Synchronised'
  const binary = Uint8Array.of(2, 1, 0, 0, 8, 0, 0, 0, 65, 0, 0, 0, 100, 0, 0, 0)
  const lyrics = '[00:00.10]歌词'
  const asf = [{ id, value: binary }, { id, value: lyrics }]
  const candidates = await collectEmbeddedLyricCandidates('song.wma', {
    parseMetadata: async () => ({ native: { asf } }),
  })
  assert.deepEqual(candidates.map(candidate => candidate.text), ['[00:00.100]A', lyrics])
})

function atom(type, ...parts) {
  const header = Buffer.alloc(8)
  header.write(type, 4, 'latin1')
  const bytes = Buffer.concat([header, ...parts])
  bytes.writeUInt32BE(bytes.length)
  return bytes
}

function m4aWithTag(name, kind, value) {
  const flags = Buffer.alloc(4)
  const item = atom('----',
    atom('mean', flags, Buffer.from('com.apple.iTunes')),
    atom('name', flags, Buffer.from(name)),
    atom('data', Buffer.from([0, 0, 0, kind]), flags, value))
  return Buffer.concat([
    atom('ftyp', Buffer.from('M4A '), flags, Buffer.from('M4A isom')),
    atom('moov', atom('udta', atom('meta', flags, atom('ilst', item)))),
  ])
}

test('read iTunes LYRICS from M4A atoms and keep timed sidecar priority', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-lyrics-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const song = path.join(dir, 'song.m4a')
  const lyrics = '[00:00.10]内嵌歌词'
  for (const kind of [0, 1, 2]) {
    const bytes = kind === 2 ? Buffer.from(lyrics, 'utf16le').swap16() : Buffer.from(lyrics)
    await fs.writeFile(song, m4aWithTag('LYRICS', kind, bytes))
    assert.deepEqual(await loadLocalLyricPayload(song), { lrc: { lyric: lyrics } })
  }
  const sidecar = '[00:00.20]外部歌词'
  await fs.writeFile(path.join(dir, 'song.lrc'), sidecar)
  assert.deepEqual(await loadLocalLyricPayload(song), { lrc: { lyric: sidecar } })
})

test('a lyricist credit is not a lyric', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-lyrics-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const song = path.join(dir, 'song.m4a')
  await fs.writeFile(song, m4aWithTag('LYRICIST', 1, Buffer.from('作词人')))
  assert.equal(await loadLocalLyricPayload(song), false)
})

test('时间轴侧车直接返回，纯文本仍让位于带时间轴的内嵌歌词', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-timed-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const song = path.join(dir, 'test.mp3')
  const sidecar = path.join(dir, 'test.lrc')
  const parseMetadata = t.mock.fn(async () => ({ common: { lyrics: '[00:02.00]内嵌' } }))
  await fs.writeFile(sidecar, '[00:01.00]外置')
  assert.equal((await loadLocalLyricPayload(song, { parseMetadata })).lrc.lyric, '[00:01.00]外置')
  assert.equal(parseMetadata.mock.callCount(), 0)
  await fs.writeFile(sidecar, '纯文本')
  assert.equal((await loadLocalLyricPayload(song, { parseMetadata })).lrc.lyric, '[00:02.00]内嵌')
  assert.equal(parseMetadata.mock.callCount(), 1)
})
