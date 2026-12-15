const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { createLocalLibrary } = require('../src/electron/localLibrary')

function wav() {
  const data = Buffer.alloc(44 + 16000)
  data.write('RIFF')
  data.writeUInt32LE(data.length - 8, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(8000, 24)
  data.writeUInt32LE(16000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(16000, 40)
  return data
}

test('多目录扫描保留顺序，按标签、JSON、LRC 优先级补全，缓存命中不重扫', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-library-'))
  t.after(() => fs.rm(root, { recursive: true, force: true }))
  const folder = path.join(root, 'album')
  const other = path.join(root, 'other')
  await fs.mkdir(folder)
  await fs.mkdir(other)
  for (const name of ['a.WAV', 'b.wav', 'c.wav', 'd.wav', 'e.wav']) await fs.writeFile(path.join(folder, name), wav())
  await fs.writeFile(path.join(folder, 'b.json'), JSON.stringify({ name: '标题', artists: ['歌手'] }))
  await fs.writeFile(path.join(folder, 'b.lrc'), '[ti:替代]\n[ar:替代]\n[al:专辑]')
  await fs.writeFile(path.join(other, 'z.wav'), wav())
  const cache = new Map()
  const library = createLocalLibrary(cache)
  const progress = []
  const first = await library.load('local', [folder, other], false, count => progress.push(count))
  assert.equal(first.count, 6)
  assert.equal(progress.at(-1), 6)
  assert.deepEqual(progress, [...progress].sort((a, b) => a - b))
  const songs = first.localFilesMetadata[0].children
  assert.deepEqual(songs.map(song => song.common.localTitle), ['a', 'b', 'c', 'd', 'e'])
  assert.equal(songs[1].format.duration, 1)
  assert.equal(songs[1].common.title, '标题')
  assert.deepEqual(songs[1].common.artists, ['歌手'])
  assert.equal(songs[1].common.album, '专辑')
  const next = await library.load('local', [folder, other], false)
  assert.equal(next.localFilesMetadata[0].children[0].id, songs[0].id)
  const changed = await library.load('local', [other], false)
  assert.equal(changed.count, 1)
  assert.equal(changed.dirTree[0].name, other)
})

test('旧曲库首次读取时去掉重复的元数据、分类和索引，保留原曲目 ID', async () => {
  const metadata = [{ children: [{ id: 'old' }] }]
  const cache = new Map([['localFiles.local', {
    cacheVersion: 2, dirTree: [{ name: '/A' }], count: 1, locaFilesMetadata: metadata,
    localFilesMetadata: metadata, derived: { classify: { albums: [] } },
  }]])
  const library = createLocalLibrary(cache, assert.fail)
  const result = await library.load('local', ['/A'], false)
  assert.equal(result.localFilesMetadata[0].children[0].id, 'old')
  assert.deepEqual(cache.get('localFiles.local'), {
    cacheVersion: 3, dirTree: [{ name: '/A' }], count: 1, localFilesMetadata: metadata,
  })
})

test('刷新、目录更换和清空阻止旧扫描回写，不影响另一类曲库', async () => {
  const scans = []
  const cache = new Map()
  const library = createLocalLibrary(cache, (name, progress, current) => new Promise(resolve => {
    scans.push({ progress, current, finish: () => resolve({ count: 1, dirTree: { name }, metadata: { children: [] } }) })
  }))
  const progress = []
  const old = library.load('local', ['/A'], false, n => progress.push(n))
  await library.load('local', ['/A'], false)
  assert.equal(scans.length, 1)
  const refresh = library.load('local', ['/A'], true)
  const other = library.load('downloaded', ['/D'], false)
  const changed = library.load('local', ['/B'], false)
  assert.deepEqual(scans.map(scan => scan.current()), [false, false, true, true])
  scans[0].progress(99)
  scans.reverse().forEach(scan => scan.finish())
  assert.equal((await changed).dirTree[0].name, '/B')
  assert.equal((await other).dirTree[0].name, '/D')
  assert.equal(await old, undefined)
  assert.equal(await refresh, undefined)
  assert.deepEqual(progress, [])
  const cleared = library.load('local', ['/C'], true)
  library.clear('local')
  scans.at(-1).finish()
  assert.equal(await cleared, undefined)
  assert.equal(cache.has('localFiles.local'), false)
  assert.equal(cache.has('localFiles.downloaded'), true)
})
