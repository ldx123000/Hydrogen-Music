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

    if (directory !== '.') return
    const { useUserStore } = await server.ssrLoadModule('/src/store/userStore.js')
    const { buildLocalLibraryIndex } = await server.ssrLoadModule('/src/utils/localLibraryIndex.js')
    const { restoreStoredQueue } = await server.ssrLoadModule('/src/utils/player/queueRestore.js')

    await t.test('下载队列和用户设置只跟踪持久化字段，不读取曲库或收藏', async () => {
      storage.set('localStore', JSON.stringify({ downloadList: [{ id: 7, al: { name: '旧' } }] }))
      storage.set('userStore', JSON.stringify({ user: { userId: 2 }, favoritePlaylistId: 22, localOnlyMode: true }))
      const { useLocalStore } = await server.ssrLoadModule('/src/store/localStore.js')
      const local = useLocalStore(pinia)
      const user = useUserStore(pinia)
      assert.equal(user.localOnlyMode, true)
      assert.equal(user.user.userId, 2)
      let reads = 0
      const songs = Array.from({ length: 1000 }, (_, id) => ({ id, get common() { reads++; return {} } }))
      local.currentSelectedSongs = songs
      local.localMusicClassify = { artists: [{ songs }] }
      user.updateLikelist(songs)
      await nextTick()
      local.isDownloading = true
      user.appOptionShow = true
      await nextTick()
      assert.deepEqual(writes, [])
      local.downloadList[0].al.name = '新'
      user.resetAccountState()
      await nextTick()
      assert.equal(reads, 0)
      assert.deepEqual(JSON.parse(storage.get('localStore')), { downloadList: [{ id: 7, al: { name: '新' } }] })
      const account = JSON.parse(storage.get('userStore'))
      assert.equal(account.localOnlyMode, true)
      assert.ok(!('user' in account) && !('favoritePlaylistId' in account))
      local.$dispose()
      user.$dispose()
    })

    await t.test('同名目录按路径查找，空目录和歌曲分开处理，索引共享歌曲对象', () => {
      const song = { id: '1', children: [], common: { artists: ['甲, 乙'], album: '专辑', title: 'TEST' } }
      const empty = { name: '同名', dirPath: '/A/同名', type: 'folder', children: [] }
      const folder = { ...empty, dirPath: '/B/同名', children: [song] }
      const root = { name: '根', dirPath: '/', children: [empty, folder] }
      const { classify, lookupIndex } = buildLocalLibraryIndex('local', [root])
      assert.deepEqual(classify.artists.map(artist => artist.name), ['甲', '乙'])
      assert.equal(lookupIndex.foldersByName['/A/同名'].songs.length, 0)
      assert.equal(lookupIndex.foldersByName['/B/同名'].songs[0], song)
      assert.equal(lookupIndex.foldersByName['/'].songs[0], song)
      assert.equal(lookupIndex.albumsById[classify.albums[0].id].songs[0], song)
      assert.equal(lookupIndex.artistsById[classify.artists[1].id].songs[0], song)
      assert.ok(lookupIndex.songSearchById['1'].includes('test'))
      assert.equal(buildLocalLibraryIndex('downloaded', root).classify, undefined)
    })

    await t.test('切换本地模式后保留在线快照，原曲缺失时重置进度和随机队列', () => {
      const local = { id: 7, type: 'local' }
      const saved = { songList: [{ id: 2 }, local], songId: '2', currentIndex: 0, progress: 17 }
      const offline = restoreStoredQueue(saved, { playMode: 3, localOnly: true, listInfo: { id: 9 } })
      assert.equal(offline.song, local)
      assert.equal(offline.progress, 0)
      assert.deepEqual(offline.shuffledList, [local])
      const online = restoreStoredQueue({ ...offline, onlinePlaybackSnapshot: offline.online }, { playMode: 0 })
      assert.equal(online.song.id, 2)
      assert.equal(online.progress, 17)
      assert.equal(online.listInfo.id, 9)
      const removed = restoreStoredQueue({ ...saved, songId: 3, currentIndex: 1 }, {})
      assert.equal(removed.song.id, 7)
      assert.equal(removed.progress, 0)
    })

    await t.test('暂停和拖动只写入进度，编辑或等长替换后保存完整队列', async t => {
      const playlists = []
      const progress = []
      globalThis.windowApi = {
        getLocalSongAssets: async () => null,
        saveLastPlaylist: data => playlists.push(JSON.parse(data)),
        saveLastPlaybackProgress: data => progress.push(data),
      }
      t.after(() => { delete globalThis.windowApi })
      const api = await server.ssrLoadModule('/src/utils/player.js')
      const player = usePlayerStore(pinia)
      const songs = Array.from({ length: 648 }, (_, id) => ({ id: id + 1, type: 'local', dt: 210000 }))
      let reads = 0
      for (const song of songs) Object.defineProperty(song, 'album', { enumerable: true, get() { reads++; return '专辑' } })
      player.songList = songs
      player.songId = 1
      player.currentIndex = 0
      api.savePlaylist()
      reads = 0
      api.changeProgress(4.25)
      api.pauseMusic()
      assert.equal(reads, 0)
      assert.equal(playlists.length, 1)
      assert.equal(progress.at(-1).progress, 4.25)
      player.songList.splice(5, 1)
      api.changeProgress(9)
      assert.equal(playlists.at(-1).songList.length, 647)
      player.songList = [...player.songList].reverse()
      api.pauseMusic()
      assert.equal(playlists.at(-1).songList[0].id, 648)

      await t.test('快速从 A 切到 B 又切回 A 时，丢弃第一次 A 的播放地址', async () => {
        player.songList = [
          { id: 1, type: 'local', url: '/a.wav' },
          { id: 2, type: 'local', url: '/b.wav' },
        ]
        const read = Promise.withResolvers()
        windowApi.getLastPlaylist = () => read.promise
        const startup = api.loadLastSong()
        const urls = ['file:///a.wav', 'file:///b.wav', '']
        windowApi.toFileUrl = () => urls.shift()
        const requests = [1, 2, 1].map(id => {
          api.setId(id, id - 1)
          return api.getSongUrl(id, id - 1, true, true)
        })
        read.resolve({ songList: [{ id: 3, type: 'local', url: '/old.wav' }], songId: 3, currentIndex: 0 })
        await Promise.all([...requests, startup])
        assert.equal(player.songList.length, 2)
        assert.equal(urls.length, 0)
        assert.equal(player.currentMusic, null)
        assert.equal(player.songId, 1)
      })
      player.$dispose()
    })
  })
}
