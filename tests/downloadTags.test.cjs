const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { parseFile } = require('music-metadata')
const { writeMp3DownloadTags } = require('../src/electron/downloadTags')

const oldLyrics = '[00:01.00]original'

function id3v2Tag(version) {
  if (!version) return Buffer.alloc(0)
  const frames = [['LYRICS', oldLyrics], ['CUSTOM_NOTE', 'keep']].map(([name, value]) => {
    const text = Buffer.from(`\0${name}\0${value}`, 'latin1')
    const frame = Buffer.alloc(version === 2 ? 6 : 10)
    if (version === 2) {
      frame.write('TXX')
      frame.writeUIntBE(text.length, 3, 3)
    } else {
      frame.write('TXXX')
      frame.writeUInt32BE(text.length, 4)
    }
    return Buffer.concat([frame, text])
  })
  const body = Buffer.concat(frames)
  const header = Buffer.from([0x49, 0x44, 0x33, version, 0, 0, 0, 0, 0, body.length])
  return Buffer.concat([header, body])
}

function taggedMp3(version, withFooter) {
  const audioFrame = Buffer.alloc(417)
  audioFrame.set([0xff, 0xfb, 0x90, 0x64])
  const audio = Buffer.concat([audioFrame, audioFrame, audioFrame])
  const footer = Buffer.alloc(withFooter ? 128 : 0)
  if (withFooter) {
    footer.write('TAGLegacy title')
    footer.write('Old album', 63)
    footer.write('1998', 93)
    footer[126] = 7
    footer[127] = 17 // Rock
  }
  const file = Buffer.concat([id3v2Tag(version), audio, footer])
  return { file, audio }
}

for (const version of [2, 3, 4, null]) {
  for (const withFooter of [true, false]) {
    const input = version ? `ID3v2.${version}` : 'no ID3v2'
    test(`MP3 download with ${input}, ${withFooter ? 'with' : 'without'} ID3v1`, async t => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-download-tags-'))
      t.after(() => fs.rm(dir, { recursive: true, force: true }))
      const filePath = path.join(dir, 'song.mp3')
      const { file, audio } = taggedMp3(version, withFooter)
      for (const lyrics of [undefined, '[00:02.00]replacement']) {
        await fs.writeFile(filePath, file)
        const patch = { title: '下载的歌曲', artist: 'A / B', artists: ['A', 'B'] }
        if (lyrics) patch.native = { 'TXXX:LYRICS': lyrics }
        await writeMp3DownloadTags(filePath, patch)

        const { common, native, format } = await parseFile(filePath)
        assert.deepEqual(format.tagTypes, ['ID3v2.4'])
        assert.equal(common.title, patch.title)
        assert.deepEqual(common.getArtists(), patch.artists)
        if (withFooter) {
          assert.equal(common.album, 'Old album')
          assert.equal(common.year, 1998)
          assert.equal(common.trackNumber, 7)
          assert.deepEqual(common.genres, ['Rock'])
        }
        const values = id => native['ID3v2.4'].filter(tag => tag.id === id).map(tag => tag.value)
        const expectedLyrics = lyrics ?? (version ? oldLyrics : undefined)
        assert.deepEqual(values('TXXX:LYRICS'), expectedLyrics ? [expectedLyrics] : [])
        assert.deepEqual(values('TXXX:CUSTOM_NOTE'), version ? ['keep'] : [])
        const bytes = await fs.readFile(filePath)
        assert.deepEqual(bytes.subarray(-audio.length), audio)
      }
    })
  }
}
