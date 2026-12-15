const assert = require('node:assert/strict')
const test = require('node:test')
const { parseBuffer } = require('music-metadata')
const { loadLocalLyricPayload } = require('../src/electron/localLyrics')

const tagId = 'WM/Lyrics_Synchronised'
const wide = text => Buffer.from(text + '\0', 'utf16le')

function dword(value) {
  const bytes = Buffer.alloc(4)
  bytes.writeUInt32LE(value)
  return bytes
}

function syncedLyrics(entries, timeFormat = 2) {
  const data = Buffer.concat(entries.flatMap(([text, time]) => [wide(text), dword(time)]))
  return Buffer.concat([Buffer.from([timeFormat, 1]), dword(data.length), wide('中文'), data])
}

// An ASF header containing one Extended Content Description object with a binary attribute.
function asfHeader(value) {
  const name = wide(tagId)
  const attr = Buffer.concat([
    Buffer.from([1, 0, name.length, 0]), name, Buffer.from([1, 0, 0, 0]), value,
  ])
  attr.writeUInt16LE(value.length, 6 + name.length)
  return Buffer.concat([
    Buffer.from('3026b2758e66cf11a6d900aa0062ce6c', 'hex'),
    dword(54 + attr.length), dword(0), dword(1), Buffer.from([1, 2]),
    Buffer.from('40a4d0d207e3d21197f000a0c95ea850', 'hex'),
    dword(24 + attr.length), dword(0), attr,
  ])
}

function load(metadata, sidecar) {
  return loadLocalLyricPayload('song.wma', {
    parseMetadata: async () => metadata,
    readdir: async () => sidecar ? ['song.lrc'] : [],
    readFile: async () => Buffer.from(sidecar),
  })
}

test('real ASF attribute decodes Chinese, emoji and 32-bit millisecond times', async () => {
  const value = syncedLyrics([['第一句🎵', 0], ['第二句', 75432]])
  const metadata = await parseBuffer(asfHeader(value), 'audio/x-ms-wma')
  metadata.native.asf.push({ id: 'WM/Lyrics', value: '普通歌词' })
  const expected = { lrc: { lyric: '[00:00.000]第一句🎵\n[01:15.432]第二句' } }
  assert.deepEqual(await load(metadata), expected)
  assert.deepEqual(await load(metadata, '无时间的外部歌词'), expected)
  const sidecar = '[00:01.50]外部同步歌词'
  assert.deepEqual(await load(metadata, sidecar), { lrc: { lyric: sidecar } })
})

test('frame timestamps use the WMA version and sample rate, rounding only the final time', async () => {
  const data = syncedLyrics([['歌词', 10]], 1)
  const value = new Uint8Array(Buffer.concat([Buffer.from([0]), data])).subarray(1)
  const native = { asf: [{ id: tagId, value }] }
  for (const [codecId, samplingFrequency, time] of [
    ['0x0160', 32000, '00:00.320'],
    ['0x0161', 32000, '00:00.640'],
    ['0x0161', 44100, '00:00.464'],
    ['0x0161', 16000, '00:00.320'],
  ]) {
    const format = { trackInfo: [{ codecId, audio: { samplingFrequency } }] }
    assert.deepEqual(await load({ native, format }), { lrc: { lyric: `[${time}]歌词` } })
  }
  assert.deepEqual(await load({ native }), { lrc: { lyric: '歌词' } })
})

test('reject malformed records as a whole and ignore non-lyric content', async () => {
  const valid = syncedLyrics([['第一句', 100], ['第二句', 200]])
  const incompleteTime = Buffer.from(valid.subarray(0, -2))
  incompleteTime.writeUInt32LE(valid.readUInt32LE(2) - 2, 2)
  const link = syncedLyrics([['https://example.com', 0]])
  link[1] = 7
  const noTerminator = syncedLyrics([['无结尾', 0]])
  noTerminator.subarray(-6).fill(0xff)
  const invalid = [
    Buffer.alloc(0), valid.subarray(0, 7), valid.subarray(0, -1), valid.subarray(0, -2),
    incompleteTime, noTerminator, link, syncedLyrics([['bad', 1]], 3),
  ]
  for (const value of invalid) {
    const asf = [{ id: tagId, value }]
    assert.equal(await load({ native: { asf } }), false)
    asf.push({ id: 'WM/Lyrics', value: '普通歌词' })
    assert.deepEqual(await load({ native: { asf } }), { lrc: { lyric: '普通歌词' } })
  }
})
