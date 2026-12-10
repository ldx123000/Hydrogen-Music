const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { parseFile } = require('music-metadata')
const { writeMp3DownloadTags } = require('../src/electron/downloadTags')

const oldLyrics = '[00:01.00]original'

function legacyMp3(version, footer) {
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
  const audioFrame = Buffer.alloc(417)
  audioFrame.set([0xff, 0xfb, 0x90, 0x64])
  const audio = Buffer.concat([audioFrame, audioFrame, audioFrame])
  return { file: Buffer.concat([header, body, audio, footer]), audio }
}

for (const version of [2, 3]) {
  for (const withFooter of [true, false]) {
    test(`ID3v2.${version} download ${withFooter ? 'with' : 'without'} ID3v1`, async t => {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-download-tags-'))
      t.after(() => fs.rm(dir, { recursive: true, force: true }))
      const filePath = path.join(dir, 'song.mp3')
      const footer = Buffer.alloc(withFooter ? 128 : 0)
      if (withFooter) footer.write('TAGLegacy title')
      const { file, audio } = legacyMp3(version, footer)
      for (const lyrics of [undefined, '[00:02.00]replacement']) {
        await fs.writeFile(filePath, file)
        const patch = { title: 'Download title', artist: 'A / B', artists: ['A', 'B'] }
        if (lyrics) patch.native = { 'TXXX:LYRICS': lyrics }
        await writeMp3DownloadTags(filePath, patch)

        const { common, native } = await parseFile(filePath)
        assert.equal(common.title, patch.title)
        assert.deepEqual(common.getArtists(), patch.artists)
        const values = id => native['ID3v2.4'].filter(tag => tag.id === id).map(tag => tag.value)
        assert.deepEqual(values('TXXX:LYRICS'), [lyrics || oldLyrics])
        assert.deepEqual(values('TXXX:CUSTOM_NOTE'), ['keep'])
        const bytes = await fs.readFile(filePath)
        assert.deepEqual(bytes.subarray(-(audio.length + footer.length)), Buffer.concat([audio, footer]))
      }
    })
  }
}
