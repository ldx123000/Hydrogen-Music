const assert = require('node:assert/strict')
const { test } = require('node:test')
const { nextTick } = require('vue')

test('桌面播放队列和音频解码', async t => {
  const { createServer } = await import('vite')
  const server = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  })
  const load = path => server.ssrLoadModule('/src/' + path + '.js')
  const { default: pinia } = await load('store/pinia')
  const { usePlayerStore } = await load('store/playerStore')
  const player = usePlayerStore(pinia)
  const playlists = []
  const decoded = []
  globalThis.windowApi = {
    toFileUrl: () => '',
    getLocalSongAssets: async () => null,
    saveLastPlaylist: data => playlists.push(JSON.parse(data)),
    saveLastPlaybackProgress() {},
  }
  const api = await load('utils/player')
  globalThis.window = new EventTarget()
  window.requestIdleCallback = callback => callback()
  window.AudioContext = class {
    async decodeAudioData(buffer) {
      decoded.push(buffer)
      return { duration: 1 }
    }
    createGain() { return { connect() {}, disconnect() {}, gain: { setValueAtTime() {} } } }
    createAnalyser() { return { connect() {}, disconnect() {} } }
  }
  t.after(() => {
    player.$dispose()
    delete globalThis.window
    delete globalThis.windowApi
    return server.close()
  })

  await t.test('随机播放复用原队列索引，插删、改 ID 和等长替换后仍取第一个匹配项', async () => {
    let reads = 0
    const songs = Array.from({ length: 2000 }, (_, id) => ({
      get id() { reads++; return id }, type: 'local',
    }))
    player.playMode = 3
    player.songList = songs
    for (let i = 0; i < 100; i++) {
      api.setId(String(1999 - i), i)
      assert.equal(player.currentIndex, 1999 - i)
      assert.equal(player.shuffleIndex, i)
    }
    assert.ok(reads <= songs.length, '队列不变时只需建立一次索引')
    player.songList.unshift({ id: '1999', type: 'local' })
    api.setId(1999, 1)
    assert.equal(player.currentIndex, 0)
    player.songList[0].id = 2
    api.setId(1999, 0)
    assert.equal(player.currentIndex, 2000)
    player.songList.splice(0, 1)
    api.setId(1999, 0)
    assert.equal(player.currentIndex, 1999)
    player.songList = [...songs].reverse()
    api.setId(1999, 0)
    assert.equal(player.currentIndex, 0)
    await nextTick()
  })

  await t.test('选曲和全部播放仅保存最终队列，当前曲目和随机顺序一致', async () => {
    const files = [1, 2, 3].map(id => ({ id, dirPath: '/' + id, common: { title: String(id) }, format: {} }))
    for (const mode of [3, 0]) {
      player.playMode = mode
      if (!mode) player.shuffledList = null
      const songs = api.localMusicHandle(files, false)
      for (const play of [
        () => api.addLocalMusicTOList('localFiles', files, 3, 2),
        () => api.playAll('localFiles', songs),
      ]) {
        playlists.length = 0
        play()
        await nextTick()
        assert.equal(playlists.length, 1)
        const saved = playlists[0]
        assert.equal(saved.songId, player.songId)
        assert.equal(saved.songList[saved.currentIndex].id, player.songId)
        if (mode === 3) {
          assert.equal(saved.shuffledList[0].id, player.songId)
          assert.equal(saved.shuffledList.length, songs.length)
          assert.equal(player.shuffleIndex, 0)
        }
      }
    }
  })

  await t.test('相同预缓冲共用读取，取消后跳过解码，完成后复用播放器', async () => {
    player.songList = [{ id: 1, type: 'local', url: '/1' }]
    player.currentIndex = 0
    player.gaplessPlayback = true
    await nextTick()
    windowApi.toFileUrl = path => 'file://' + path
    const reads = []
    windowApi.readLocalAudioBuffer = path => {
      const request = Promise.withResolvers()
      reads.push({ path, ...request })
      return request.promise
    }
    const b = { id: 2, type: 'local', url: '/2' }
    const c = { id: 3, type: 'local', url: '/3' }
    const stale = api.preloadGaplessSongPlayback(b)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(api.preloadGaplessSongPlayback(b), stale)
    const current = api.preloadGaplessSongPlayback(c)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(reads.map(r => r.path), ['/2', '/3'])
    reads[0].resolve(new Uint8Array(10))
    assert.equal(await stale, null)
    assert.equal(decoded.length, 0)
    const audio = new Uint8Array([1, 2, 3])
    reads[1].resolve(audio)
    const entry = await current
    assert.equal(entry.songId, 3)
    assert.equal(decoded.length, 1)
    assert.equal(decoded[0], audio.buffer)
    assert.equal(await api.preloadGaplessSongPlayback(c), entry)
    player.gaplessPlayback = false
    await nextTick()
    assert.equal(entry.howl.state(), 'unloaded')
  })

  await t.test('在线音频只截取子视图，HiFi 分析直接消费独立缓冲，卸载后不再解码', async () => {
    const { createDecodedAudioPlayer } = await load('utils/player/webAudioGapless')
    const { createHifiOutputPlayer } = await load('utils/player/hifiOutputPlayer')
    const audio = new Uint8Array([1, 2, 3, 4])
    windowApi.requestAudioArrayBuffer = async () => audio.subarray(1, 3)
    const playback = await createDecodedAudioPlayer('https://example.org/audio')
    assert.deepEqual([...new Uint8Array(decoded.at(-1))], [2, 3])
    playback.unload()
    windowApi.startHifiOutput = async () => ({ ok: true, sessionId: 1, state: { loaded: true } })
    windowApi.onHifiOutputEvent = () => () => {}
    windowApi.readLocalAudioBuffer = async () => audio
    const hifi = await createHifiOutputPlayer('/audio.wav')
    assert.ok(await hifi.prepareAnalyser())
    assert.equal(decoded.at(-1), audio.buffer)
    hifi.unload()
    const count = decoded.length
    const pending = Promise.withResolvers()
    windowApi.readLocalAudioBuffer = () => pending.promise
    const other = await createHifiOutputPlayer('/other.wav')
    const preparing = other.prepareAnalyser()
    other.unload()
    pending.resolve(new Uint8Array(8))
    assert.equal(await preparing, null)
    assert.equal(decoded.length, count)
  })
})
