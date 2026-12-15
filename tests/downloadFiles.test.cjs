const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const test = require('node:test')
const { prepareDownloadDestination, writeLyricFileIfNeeded } = require('../src/electron/downloadFiles')
const { buildDownloadLyrics } = require('../src/electron/downloadLyrics')

test('下载原文、翻译和罗马音按毫秒合并，保留多时间标签和同一时间的原始行序', () => {
  const lyrics = {
    lrc: '[ti:旧名]\n作词：甲\n[01:02.1][00:01:03]原文\n[00：01．030]第二句',
    tlyric: '[00:01.03]译文\n[00:03.2]补充',
    romalrc: '[00:01.030]罗马音',
  }
  const result = buildDownloadLyrics({ lyrics, fileName: '歌名', artists: ['甲', '乙'], album: '专辑' })
  const text = '[ti:歌名]\n[ar:甲 / 乙]\n[al:专辑]\n作词：甲\n' +
    '[00:01.030]原文\n[00:01.030]第二句\n[00:01.030]译文\n[00:01.030]罗马音\n[00:03.200]补充\n[01:02.100]原文\n'
  assert.deepEqual(result, { sidecar: '[by:Hydrogen Music]\n' + text, embedded: text })
})

test('纯文本歌词内嵌时去掉头部和标记，外置歌词保留标题与正文', () => {
  const lyrics = { lrc: '[by:旧来源]\n[副歌] 第一行\n第二  行' }
  assert.deepEqual(buildDownloadLyrics({ lyrics, fileName: '歌名' }), {
    embedded: '第一行\n第二 行',
    sidecar: '[by:Hydrogen Music]\n[ti:歌名]\n[副歌] 第一行\n第二  行\n',
  })
})

test('两种下载目录设置都保留同名歌曲及原来的 LRC，重名后缀放在扩展名前', async t => {
  const downloadFolder = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-music-download-'))
  t.after(() => fs.rm(downloadFolder, { recursive: true, force: true }))
  const source = { name: '甲 / 乙', type: '.MP3' }
  for (const downloadCreateSongFolder of [false, true]) {
    const local = { downloadFolder, downloadCreateSongFolder }
    const dir = downloadCreateSongFolder ? path.join(downloadFolder, '甲 乙') : downloadFolder
    const first = await prepareDownloadDestination(source, local)
    assert.equal(first, path.join(dir, '甲 乙.mp3'))
    await fs.writeFile(first, 'original')
    const second = await prepareDownloadDestination(source, local)
    assert.equal(second, path.join(dir, '甲 乙 (1).mp3'))
    assert.equal(await fs.readFile(first, 'utf8'), 'original')
    const lrc = path.join(dir, '甲 乙.lrc')
    await writeLyricFileIfNeeded(lrc, '已有歌词')
    await writeLyricFileIfNeeded(lrc, '新歌词')
    assert.equal(await fs.readFile(lrc, 'utf8'), '已有歌词')
  }
  const conflict = path.join(downloadFolder, '测试')
  await fs.writeFile(conflict, '已有文件')
  const file = await prepareDownloadDestination({ name: '测试', type: 'flac' }, { downloadFolder, downloadCreateSongFolder: true })
  assert.equal(file, path.join(downloadFolder, '测试 (1)', '测试.flac'))
  await assert.rejects(prepareDownloadDestination(source, { downloadFolder: conflict }), { code: 'EEXIST' })
})
