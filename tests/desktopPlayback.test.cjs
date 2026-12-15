const assert = require('node:assert/strict')
const { test } = require('node:test')
const { nextTick, markRaw } = require('vue')

test('桌面歌词与播放采样', async t => {
  const { createServer } = await import('vite')
  const server = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, ws: false, hmr: false },
  })
  const load = path => server.ssrLoadModule('/src/' + path + '.js')
  const { default: pinia } = await load('store/pinia')
  const { usePlayerStore } = await load('store/playerStore')
  const player = usePlayerStore(pinia)
  t.after(() => {
    player.$dispose()
    delete globalThis.window
    delete globalThis.windowApi
    return server.close()
  })
  const { createLyricIndexLookup, buildLyricsTimeline } = await load('utils/lyricCore')
  const { applyLyricLineOffsets } = await load('utils/lyricLineOffset')
  const { splitCombinedCloudLyricPayload } = await load('utils/player/lyricPayload')

  await t.test('二分定位同一时间的最后一行，重复播放查询不扫描全部歌词', () => {
    let reads = 0
    const rows = Array.from({ length: 1000 }, (_, i) => ({
      get untimed() { reads++; return false }, get time() { reads++; return Math.floor(i / 2) },
    }))
    const lookup = createLyricIndexLookup(rows)
    reads = 0
    for (let i = 0; i < 100; i++) assert.equal(lookup(i), 2 * i + 1)
    assert.ok(reads <= 1000, '每次最多读取 10 行')
    assert.equal(lookup(-1), 0)
    assert.equal(lookup(NaN), -1)
    assert.equal(lookup(800), 999)
    assert.equal(createLyricIndexLookup([])(0), -1)
    const pure = createLyricIndexLookup([{ lyric: '' }, { lyric: '句子', untimed: true }])
    assert.equal(pure(50), 1)
  })

  await t.test('时间标签、云盘多语拆分、逐行偏移及重名行键保持一致', () => {
    const data = { lrc: { lyric: '前言\n[00:02.1][00：01：01]原文\n[00:01.010]翻译\n[00:01.01]roma' } }
    const parts = splitCombinedCloudLyricPayload(data)
    assert.equal(parts.romalrc.lyric, '[00:01.010]roma')
    const rows = buildLyricsTimeline(data, { isLocal: true })
    assert.deepEqual(rows.map(row => row.time), [0, 1.01, 2.1])
    assert.equal(rows[1].tlyric, '翻译')
    const duplicate = [...rows, rows[2]]
    const keys = applyLyricLineOffsets(duplicate, {}, 'song:1').map(line => line.lyricLineKey)
    assert.equal(keys[3], keys[2] + '#1')
    const shifted = applyLyricLineOffsets(duplicate, { 'song:1': { [keys[2]]: -1 } }, 'song:1')
    assert.deepEqual(shifted.map(row => row.time), [0, 1.01, 3.1, 3.1])
    assert.equal(createLyricIndexLookup(shifted)(2.9), 3)
    assert.equal(duplicate[2].time, 2.1)
  })

  await t.test('在线歌词保留原有 120 毫秒边界上的译文匹配', () => {
    const rows = buildLyricsTimeline({
      lrc: { lyric: '[00:00.998]原文' },
      tlyric: { lyric: '[00:01.118]译文' },
    })
    assert.equal(rows[0].tlyric, '译文')
  })

  await t.test('桌面歌词按需订阅，拖动只发最终位置，关闭和重新打开不会累积监听', async () => {
    globalThis.window = new EventTarget()
    const sent = []
    const requests = new Set()
    window.electronAPI = {
      isLyricWindowVisible: async () => false,
      createLyricWindow: async () => ({ success: true }),
      closeLyricWindow: async () => ({ success: true }),
      getCurrentLyricData(fn) { requests.add(fn); return () => requests.delete(fn) },
      onDesktopLyricClosed() { return () => {} },
      updateLyricData(data) { sent.push(data) },
    }
    const desktop = await load('utils/desktopLyric')
    const runtime = await load('composables/usePlayerRuntime')
    player.songList = [{ id: 1, type: 'local', name: '曲目' }]
    player.songId = 1
    player.time = 3600
    player.lyric = { lrc: { lyric: '[00:01]第一句\n[00:02]第二句' } }
    runtime.initLyricRuntime()
    desktop.initDesktopLyric()
    desktop.initDesktopLyric()
    await nextTick()
    for (let i = 0; i < 3; i++) {
      await desktop.toggleDesktopLyric()
      await nextTick()
      assert.equal(requests.size, 1)
      assert.equal(sent.at(-1).type, 'song-change')
      assert.equal(sent.at(-1).lyrics.length, 2)
      assert.equal(sent.at(-1).duration, 3600)
      const before = sent.length
      window.dispatchEvent(new Event('playback:seek-drag-start'))
      player.progress = 2.5
      await nextTick()
      assert.equal(sent.length, before)
      window.dispatchEvent(new CustomEvent('mediaSession:seeked', { detail: { toTime: 2.5 } }))
      await nextTick()
      assert.equal(sent.length, before + 1)
      assert.equal(sent.at(-1).syncReason, 'seek')
      assert.equal(sent.at(-1).currentIndex, 1)
      await desktop.toggleDesktopLyric()
      await nextTick()
      assert.equal(requests.size, 0)
      player.progress = 0
      await nextTick()
      assert.equal(sent.length, before + 1)
    }
    runtime.destroyLyricRuntime()
    desktop.destroyDesktopLyric()
    delete globalThis.window
  })

  await t.test('无缝播放仅在尾部高频采样，跳回中间恢复常规频率，暂停后停止', async t => {
    globalThis.windowApi = { saveLastPlaylist() {}, saveLastPlaybackProgress() {} }
    const api = await load('utils/player')
    const timers = new Map()
    let now = 5000
    t.mock.method(Date, 'now', () => now)
    t.mock.method(globalThis, 'setInterval', (fn, delay) => { timers.set(fn, delay); return fn })
    t.mock.method(globalThis, 'clearInterval', fn => timers.delete(fn))
    let seek = 5
    const duration = t.mock.fn(() => 180)
    player.currentMusic = markRaw({ duration, seek: () => seek, pause() {}, playing: () => true })
    player.time = 180
    player.gaplessPlayback = true
    player.playMode = 0
    player.playing = true
    await nextTick()
    api.startProgress()
    assert.deepEqual([...timers.values()], [200])
    const tick = position => {
      seek = position
      now += 200
      const before = duration.mock.callCount()
      timers.keys().next().value()
      assert.equal(duration.mock.callCount() - before, 1)
    }
    tick(100)
    assert.equal(player.progress, 100)
    tick(178.5)
    assert.deepEqual([...timers.values()], [25])
    tick(100)
    assert.deepEqual([...timers.values()], [200])
    api.changeProgressByDragStart()
    player.playing = false
    await nextTick()
    api.pauseMusic()
    assert.equal(timers.size, 0)
  })

  await t.test('上一首暂停的淡出结束时，不再暂停已经切换的新歌', async () => {
    const api = await load('utils/player')
    globalThis.window = new EventTarget()
    globalThis.windowApi = { saveLastPlaylist() {}, saveLastPlaybackProgress() {} }
    let onFade
    player.volume = 0.5
    player.playing = true
    player.currentMusic = markRaw({
      fade() {}, once(event, fn) { assert.equal(event, 'fade'); onFade = fn },
      seek: () => 4, pause: assert.fail,
    })
    api.pauseMusic()
    player.currentMusic = markRaw({ seek: () => 0 })
    onFade()
    assert.equal(player.playing, true)
    player.playing = false
    await nextTick()
  })
})
