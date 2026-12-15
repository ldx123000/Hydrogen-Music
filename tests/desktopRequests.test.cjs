const assert = require('node:assert/strict')
const { test } = require('node:test')
const { setImmediate: flush } = require('node:timers/promises')
const { watch } = require('vue')

test('桌面请求、预取和账号隔离', async t => {
  const { createServer } = await import('vite')
  const server = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, ws: false, hmr: false },
  })
  const load = path => server.ssrLoadModule('/src/' + path + '.js')
  const { default: pinia } = await load('store/pinia')
  const { useCloudStore } = await load('store/cloudStore')
  const { useUserStore } = await load('store/userStore')
  const cloud = useCloudStore(pinia)
  const user = useUserStore(pinia)
  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key),
    setItem: (key, value) => storage.set(key, value),
    removeItem: key => storage.delete(key),
  }
  globalThis.windowApi = {}
  t.after(() => {
    delete globalThis.localStorage
    delete globalThis.windowApi
    delete globalThis.Image
    delete globalThis.Audio
    return server.close()
  })

  function mockNcm(handler) {
    windowApi.requestNcmApi = async ({ url, params }) => ({
      status: 200, data: await handler(new URL(url).pathname, params),
    })
  }

  await t.test('并发共享、刷新乱序、超时失效、容量淘汰和失败重试', async t => {
    const { createRequestCache } = await import('../src/utils/requestCache.mjs')
    const cache = createRequestCache({ limit: 2, ttl: 200 })
    let now = 0
    t.mock.method(Date, 'now', () => now)
    const old = Promise.withResolvers()
    const task = cache.load('a', () => old.promise)
    assert.equal(cache.load('a', assert.fail), task)
    await cache.load('a', async () => 2, true)
    old.resolve(1)
    assert.equal(await task, 1)
    assert.equal(cache.get('a'), 2)
    now = 201
    assert.equal(cache.get('a'), undefined)
    await assert.rejects(cache.load('a', async () => { throw Error('读取失败') }), /读取失败/)
    for (const id of ['a', 'b', 'c']) await cache.load(id, async () => id)
    assert.equal(cache.get('a'), undefined)
    assert.equal(cache.get('b'), 'b')
    await assert.rejects(cache.load('b', async () => { throw Error('刷新失败') }, true), /刷新失败/)
    assert.equal(await cache.load('b', async () => 'new'), 'new')
    const pending = cache.load('d', async () => 4)
    cache.clear()
    await pending
    assert.equal(cache.get('d'), undefined)
  })

  await t.test('播放优先取得地址，下载等待真实格式，旧地址探测结果不能覆盖新地址', async () => {
    const { resolveMatchedTrackByQualityPreference: resolve } = await load('utils/musicUrlResolver')
    const probes = [Promise.withResolvers(), Promise.withResolvers()]
    let urls = 0
    let reads = 0
    mockNcm(path => {
      assert.equal(path, '/song/url/match')
      return { proxyUrl: 'https://example.org/' + (++urls) + '.mp3' }
    })
    windowApi.getRemoteAudioMetadata = () => probes[reads++].promise
    const first = await resolve(12, 'hires')
    let finished = false
    const download = resolve(12, 'hires', { waitForMetadata: true }).then(track => {
      finished = true
      return track
    })
    await flush()
    assert.equal(finished, false)
    assert.equal(reads, 1)
    const second = await resolve(12, 'hires', { force: true })
    assert.notEqual(second.url, first.url)
    probes[1].resolve({ type: 'mp3', bitrate: 192000 })
    probes[0].resolve({ type: 'flac', sampleRate: 96000, bitsPerSample: 24 })
    const track = await download
    assert.deepEqual([track.url, track.type, track.level, track.sr], [first.url, 'flac', 'hires', 96000])
    const current = await resolve(12, 'hires')
    assert.deepEqual([current.url, current.type, current.level], [second.url, 'mp3', 'higher'])
    assert.deepEqual([urls, reads], [2, 2])
  })

  await t.test('同一专辑仅预取主封面，两首歌的歌词无需等待音频地址', async () => {
    const { prefetchSongAssets } = await load('utils/player/assetPrefetch')
    const { getLyricWithCloudFallback } = await load('utils/player/lyricFallback')
    const covers = []
    globalThis.Image = class {
      set src(url) { covers.push(url); queueMicrotask(() => this.onload()) }
    }
    const audio = Promise.withResolvers()
    const lyrics = Promise.withResolvers()
    const requested = []
    mockNcm((path, { id }) => {
      if (path === '/song/url/v1') return audio.promise
      assert.equal(path, '/lyric')
      requested.push(id)
      return lyrics.promise
    })
    const song = { id: 31, name: '歌', ar: [{ name: '歌手' }], al: { picUrl: 'https://example.org/main' },
      blurPicUrl: 'https://example.org/blur', coverUrl: 'https://example.org/another' }
    const prefetch = prefetchSongAssets(song)
    await flush()
    const playback = getLyricWithCloudFallback(song)
    const next = prefetchSongAssets({ ...song, id: 32 })
    await flush()
    assert.deepEqual(requested, [31, 32])
    lyrics.resolve({ lrc: { lyric: '[00:01]测试' } })
    const [assets, direct] = await Promise.all([prefetch, playback, next])
    assert.equal(assets.lyric.lrc.lyric, direct.lrc.lyric)
    assert.deepEqual(covers, ['https://example.org/main?param=128y128', 'https://example.org/main?param=1024y1024'])
    audio.resolve({ data: [] })
    await flush()
  })

  await t.test('本地预取与播放共享一次读取，只保留两首，重新扫描后重新读取', async () => {
    const { loadLocalSongAssets: read } = await load('utils/player/assetPrefetch')
    const { scanMusic } = await load('utils/locaMusic')
    let reads = 0
    windowApi.getLocalSongAssets = async path => ({ localCover: path, lyric: { lrc: String(++reads) } })
    const song = { url: '/a.flac' }
    const [first, second] = await Promise.all([read(song), read(song)])
    assert.equal(first, second)
    assert.equal(first.lyric.lrc.lyric, '1')
    await read({ url: '/b.wav' })
    await read({ url: '/c.wav' })
    assert.equal((await read(song)).lyric.lrc.lyric, '4')
    windowApi.localMusicCount = () => {}
    windowApi.localMusicFiles = fn => fn(null, { type: 'local', dirTree: [], localFilesMetadata: [] })
    windowApi.scanLocalMusic = () => {}
    scanMusic({ type: 'local' })
    assert.equal((await read(song)).lyric.lrc.lyric, '5')
  })

  await t.test('云盘按两个 ID 定位，保留首个匹配项，修改和退出后索引同步更新', async () => {
    const { getLyricWithCloudFallback } = await load('utils/player/lyricFallback')
    let reads = 0
    cloud.cloudSongs = Array.from({ length: 500 }, (_, i) => ({
      songId: 1001 + i, simpleSong: { get id() { reads++; return i + 1 } },
    }))
    cloud.cloudSongs.push({ songId: 1500, simpleSong: { id: 501 } })
    assert.equal(cloud.itemsByTrackId.get('1500'), cloud.itemsByTrackId.get('500'))
    reads = 0
    mockNcm((path, { id }) => {
      assert.equal(path, '/lyric')
      return { lrc: { lyric: '曲目' + id } }
    })
    for (let i = 0; i < 100; i++) {
      assert.equal((await getLyricWithCloudFallback(1500)).lrc.lyric, '曲目500')
    }
    assert.ok(reads < 500)
    cloud.cloudSongs[499].songId = 2000
    assert.equal(cloud.itemsByTrackId.get('1500').simpleSong.id, 501)
    cloud.resetAccountState()
    assert.equal(cloud.itemsByTrackId.size, 0)
  })

  await t.test('切换账号时停止请求旧云盘后续批次的歌曲详情', async () => {
    const first = Promise.withResolvers()
    const batches = []
    mockNcm((path, params) => {
      if (path === '/user/cloud') {
        return { data: Array.from({ length: 240 }, (_, i) => ({ simpleSong: { id: i + 1 } })) }
      }
      assert.equal(path, '/song/detail')
      batches.push(params.ids.split(',').length)
      return first.promise
    })
    const refresh = cloud.refreshCloudData(7)
    await flush()
    cloud.resetAccountState()
    first.resolve({ songs: [] })
    assert.equal(await refresh, false)
    assert.deepEqual(batches, [100])
    assert.equal(cloud.cloudSongs, null)
  })

  await t.test('塞壬同专辑并发加载一次，时长响应式更新并合并存盘，关停后不再加载下一张', async () => {
    const { useSirenStore } = await load('store/sirenStore')
    const siren = useSirenStore(pinia)
    const requests = []
    const durations = []
    let released = 0
    windowApi.requestTrustedResource = async ({ url }) => {
      const path = new URL(url).pathname
      requests.push(path)
      if (path === '/api/albums') return { code: 0, data: [{ cid: 'a' }, { cid: 'b' }] }
      if (path === '/api/album/a/detail') return { code: 0, data: { cid: 'a', songs: [{ cid: 's' }, { cid: 't' }] } }
      return { code: 0, data: { sourceUrl: url } }
    }
    globalThis.Audio = class {
      set src(url) { this.duration = url.endsWith('s') ? 90 : 120; queueMicrotask(() => this.onloadedmetadata()) }
      removeAttribute(key) { assert.equal(key, 'src') }
      load() { released++ }
    }
    const stop = watch(() => siren.albumDetailsById.a?.songs[0].dt, value => durations.push(value))
    const [first, second] = await Promise.all([siren.ensureAlbumDetail('a'), siren.ensureAlbumDetail('a')])
    assert.equal(first, second)
    await siren.preloadAllDurations(() => released < 2)
    assert.ok(durations.includes(90000))
    assert.equal(released, 2)
    assert.deepEqual(requests.sort(), ['/api/album/a/detail', '/api/albums', '/api/song/s', '/api/song/t'])
    assert.deepEqual(JSON.parse(storage.get('siren_song_durations')), { s: 90000, t: 120000 })
    await siren.ensureAlbumDetail('a', true)
    assert.deepEqual(siren.albumDetailsById.a.songs.map(song => song.dt), [90000, 120000])
    assert.equal(released, 2)
    stop()
  })

  await t.test('切换账号后丢弃原账号迟到的收藏数据及旧播放地址', async () => {
    const session = await load('utils/accountSession')
    const { resolveTrackByQualityPreference: resolve } = await load('utils/musicUrlResolver')
    storage.set('cookie:MUSIC_U', 'first')
    storage.set('cookie:__csrf', 'csrf')
    user.cloudDiskPage = false
    windowApi.clearNcmApiCookies = async () => {}
    const likes = Promise.withResolvers()
    const lists = Promise.withResolvers()
    const pending = []
    let id = 7
    mockNcm(path => {
      if (path === '/user/account') return { profile: { userId: id } }
      if (path === '/song/url/v1') return { data: [{ url: 'url-' + id }] }
      if (id === 7) {
        pending.push(path)
        return path === '/likelist' ? likes.promise : lists.promise
      }
      if (path === '/likelist') return { ids: [88] }
      if (path === '/user/playlist') return { playlist: [{ id: 888 }] }
      assert.fail(path)
    })
    const old = session.initializeCurrentAccountSession()
    await flush()
    assert.deepEqual(pending.sort(), ['/likelist', '/user/playlist'])
    assert.equal((await resolve(1, 'higher')).url, 'url-7')
    id = 8
    await session.applyLoginSession({ cookie: 'MUSIC_U=second; __csrf=csrf' })
    likes.resolve({ ids: [77] })
    lists.resolve({ playlist: [{ id: 777 }] })
    assert.equal(await old, null)
    assert.deepEqual(user.likelist, [88])
    assert.equal(user.favoritePlaylistId, 888)
    assert.equal((await resolve(1, 'higher')).url, 'url-8')
  })

  await t.test('并发设置读取期间用户保存新值，两位调用方均取得独立的新快照', async () => {
    const { getSettingsSnapshot, setCachedSettingsSnapshot } = await load('utils/settingsSnapshot')
    const old = Promise.withResolvers()
    let reads = 0
    windowApi.getSettings = () => { reads++; return old.promise }
    const both = Promise.all([getSettingsSnapshot(), getSettingsSnapshot()])
    setCachedSettingsSnapshot({ quality: 'hires' })
    old.resolve({ quality: 'standard' })
    const [first, second] = await both
    assert.equal(reads, 1)
    first.quality = 'higher'
    assert.equal(second.quality, 'hires')
    assert.equal((await getSettingsSnapshot()).quality, 'hires')
  })

  await t.test('下载队列在解析、传输时暂停或删除，迟到的回调不串歌或跳过下一首', async t => {
    const { useLocalStore } = await load('store/localStore')
    const { initDownloadManager } = await load('utils/downloadManager')
    const local = useLocalStore(pinia)
    local.downloadedFolderSettings = '/music'
    const urls = new Map()
    const sent = []
    const controls = []
    let done
    windowApi.downloadNext = fn => { done = fn }
    windowApi.downloadError = () => {}
    windowApi.download = file => sent.push(structuredClone(file))
    windowApi.downloadCancel = () => controls.push('cancel')
    windowApi.downloadPause = () => controls.push('pause')
    windowApi.downloadResume = () => controls.push('resume')
    mockNcm((path, { id }) => {
      if (path === '/lyric') return { lrc: { lyric: '歌词' + id } }
      assert.equal(path, '/song/url/v1')
      const promise = Promise.withResolvers()
      urls.set(id, promise)
      return promise.promise
    })
    const song = id => ({ name: '歌' + id, id, ar: [{ name: '歌手' + id }], al: { name: '专辑' + id } })
    const resolve = async id => {
      urls.get(id).resolve({ data: [{ url: 'https://example.org/' + id, type: 'flac' }] })
      await flush()
    }
    const { effectScope } = require('vue')
    const scope = effectScope()
    t.after(() => scope.stop())
    // 只跳过通知动画和完成后的目录扫描。
    t.mock.method(globalThis, 'setTimeout', () => 1)
    scope.run(initDownloadManager)
    local.updateDownloadList([song(101), song(102), song(102)])
    await flush()
    assert.equal(local.downloadList.length, 2)
    local.downloadList.shift()
    await flush()
    await resolve(101)
    assert.equal(sent.length, 0)
    local.isDownloading = false
    await resolve(102)
    assert.equal(sent.length, 0)
    local.isDownloading = true
    await flush()
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0], {
      id: 102, name: '歌102', artists: ['歌手102'], album: '专辑102',
      url: 'https://example.org/102', type: 'flac', source: 'netease', coverUrl: null,
      lyrics: { id: 102, lrc: '歌词102', tlyric: null, romalrc: null },
    })
    local.isDownloading = false
    await flush()
    local.updateDownloadList(song(103))
    await flush()
    assert.equal(local.isDownloading, false)
    local.isDownloading = true
    await flush()
    local.downloadList.shift()
    await flush()
    assert.deepEqual(controls, ['pause', 'resume', 'cancel'])
    assert.equal(urls.has(103), false)
    done()
    await flush()
    await resolve(103)
    local.downloadList = []
    await flush()
    assert.equal(local.isDownloading, false)
    local.updateDownloadList(song(104))
    await flush()
    done()
    await flush()
    await resolve(104)
    assert.deepEqual(sent.map(item => item.id), [102, 103, 104])
    done()
    await flush()
    assert.equal(local.downloadList.length, 0)
    assert.equal(local.isDownloading, false)
    windowApi.requestTrustedResource = async ({ url }) => url.endsWith('/song/new')
      ? { code: 0, data: { sourceUrl: 'https://example.org/song.wav', lyricUrl: 'https://example.org/new.lrc' } }
      : '歌词'
    local.updateDownloadList({ id: 'siren:new', sourceId: 'new', source: 'siren', name: '新歌', artists: ['歌手'] })
    await flush()
    assert.equal(sent.at(-1).type, 'wav')
    assert.equal(sent.at(-1).lyrics.lrc, '歌词')
    assert.deepEqual(sent.at(-1).artists, ['歌手'])
    done()
    await flush()
    assert.equal(local.isDownloading, false)
  })
})
