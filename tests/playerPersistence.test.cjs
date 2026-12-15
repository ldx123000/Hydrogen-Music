const assert = require('node:assert/strict')
const path = require('node:path')
const { test } = require('node:test')
const { nextTick } = require('vue')

for (const [platform, directory, defaultVolume] of [['桌面端', '.', 0.3], ['Android', 'apps/android', 0.7]]) {
  test(`${platform}播放器持久化`, async t => {
    const { createServer } = await import('vite')
    const server = await createServer({
      root: path.resolve(__dirname, '..', directory), configFile: false,
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    })
    t.after(() => server.close())
    const storage = new Map()
    const writes = []
    globalThis.localStorage = {
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) { storage.set(key, value); writes.push(key) },
    }
    t.after(() => { delete globalThis.localStorage })

    const { default: pinia } = await server.ssrLoadModule('/src/store/pinia.js')
    const { usePlayerStore } = await server.ssrLoadModule('/src/store/playerStore.js')
    const { normalizeQueueSongs } = await server.ssrLoadModule('/src/utils/player/queueSong.js')
    const saved = () => JSON.parse(storage.get('playerStore'))
    t.afterEach(() => {
      delete pinia.state.value.playerStore
      storage.clear()
      writes.length = 0
    })

    await t.test('打开详情、更新进度和切歌都不遍历队列和歌词', async () => {
      const player = usePlayerStore(pinia)
      assert.equal(player.volume, defaultVolume)
      let reads = 0
      const songs = normalizeQueueSongs(Array.from({ length: 648 }, (_, id) => ({
        id, name: '歌曲' + id, al: { name: '专辑' + id }, ar: [{ name: '歌手' + id }],
      })))
      for (const song of songs) {
        const album = song.al
        Object.defineProperty(song, 'al', { enumerable: true, get() { reads++; return album } })
      }
      player.songList = songs
      player.shuffledList = [...songs].reverse()
      player.lyricsObjArr = [{ get lyric() { reads++; return '歌词' } }]
      await nextTick()
      assert.equal(reads, 0)

      player.widgetState = false
      await nextTick()
      player.progress = 12.5
      player.togetherRoomActive = true
      await nextTick()
      assert.equal(reads, 0)
      assert.deepEqual(writes, [])

      player.$patch({ currentIndex: 1, songId: 1, time: 210 })
      await nextTick()
      const settings = saved()
      assert.equal(settings.songId, 1)
      assert.equal(settings.currentIndex, 1)
      assert.equal(settings.time, 210)
      for (const key of ['songList', 'shuffledList', 'lyricsObjArr', 'widgetState', 'progress', 'togetherRoomActive']) {
        assert.ok(!(key in settings), key)
      }
      player.$persist()
      assert.equal(reads, 0)
      assert.deepEqual(writes, ['playerStore'])
      player.$dispose()
    })

    await t.test('恢复旧音量和进度，只回写设置，保留嵌套修改', async () => {
      storage.set('playerStore', JSON.stringify({
        volume: 65, progress: 42, playMode: 3, shuffleIndex: 5, listInfo: { type: 'playlist', id: 8 },
        lyricLineOffsets: { 8: { 2: 100 } }, widgetState: false, songList: [{ id: 8 }], togetherRoomActive: true,
      }))
      const player = usePlayerStore(pinia)
      assert.equal(player.volume, 0.65)
      assert.equal(player.progress, 42)
      assert.equal(player.playMode, 3)
      assert.equal(player.shuffleIndex, 5)
      assert.equal(player.widgetState, true)
      assert.equal(player.songList, null)
      assert.equal(player.togetherRoomActive, false)
      player.progress = 53
      await nextTick()
      assert.equal(writes.length, 0)

      player.lyricType.push('trans')
      await nextTick()
      assert.deepEqual(saved().lyricType, ['original', 'trans'])
      assert.equal(saved().volume, 0.65)
      assert.ok(!('progress' in saved()))
      player.listInfo.id = 10
      await nextTick()
      assert.equal(saved().listInfo.id, 10)
      player.lyricLineOffsets[8][2] = -200
      await nextTick()
      assert.equal(saved().lyricLineOffsets[8][2], -200)
      player.lyricType = [...player.lyricType]
      await nextTick()
      assert.equal(writes.length, 3)

      storage.set('playerStore', JSON.stringify({ volume: 0, progress: 1, playing: true }))
      player.$hydrate()
      assert.equal(player.volume, 0)
      assert.equal(player.progress, 53)
      assert.equal(player.playing, false)
      player.$dispose()
    })

    await t.test('手动保存立即生效，释放播放器后停止监听', async () => {
      const player = usePlayerStore(pinia)
      player.volume = 0.45
      player.$persist()
      assert.equal(saved().volume, 0.45)
      await nextTick()
      player.$dispose()
      player.volume = 0.2
      await nextTick()
      assert.deepEqual(writes, ['playerStore'])
    })
  })
}
