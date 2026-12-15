const assert = require('node:assert/strict')
const { test } = require('node:test')

test('桌面歌单分页和搜索缓存', async t => {
  const { createServer } = await import('vite')
  const server = await createServer({
    configFile: false, optimizeDeps: { noDiscovery: true },
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
  })
  let reads = 0
  globalThis.localStorage = {
    getItem(key) { if (key === 'cookie:MUSIC_U') reads++; return null },
    setItem() {},
  }
  let detailRequests = 0
  const pages = []
  const ids = Array.from({ length: 508 }, (_, i) => i + 1)
  ids[333] = 1
  globalThis.windowApi = {
    requestNcmApi({ url, params }) {
      const pathname = new URL(url).pathname
      if (pathname === '/playlist/detail/dynamic') return { status: 200, data: { subscribed: true } }
      if (pathname === '/playlist/detail') {
        detailRequests++
        const tracks = [1, 2, 4, 303].map(id => ({ id, name: '原曲' + id }))
        const playlist = { id: params.id, trackIds: ids.map(id => ({ id })), tracks }
        return { status: 200, data: { playlist } }
      }
      assert.equal(pathname, '/song/detail')
      const requested = params.ids.split(',').map(Number)
      return new Promise(resolve => pages.push({
        requested,
        finish() {
          const songs = [...requested].reverse().map(id => ({ id, name: '分页' + id }))
          const privileges = requested.map(id => ({ id, fee: id === 3 ? 4 : 0 }))
          resolve({ status: 200, data: { songs, privileges } })
        },
      }))
    },
  }
  t.after(() => {
    delete globalThis.windowApi
    delete globalThis.localStorage
    return server.close()
  })
  const { default: pinia } = await server.ssrLoadModule('/src/store/pinia.js')
  const { mapSongsPlayableStatus } = await server.ssrLoadModule('/src/utils/songStatus.js')
  const { useLibraryStore } = await server.ssrLoadModule('/src/store/libraryStore.js')
  const store = useLibraryStore(pinia)
  const flush = () => new Promise(resolve => setImmediate(resolve))

  await t.test('批量判断权限时每批只读取一次登录状态', () => {
    reads = 0
    const songs = mapSongsPlayableStatus(Array.from({ length: 1000 }, (_, id) => ({ id, fee: 1 })))
    assert.ok(songs.every(song => !song.playable && song.vipOnly))
    assert.equal(reads, 1)
  })

  await t.test('按原始顺序合并乱序返回的页面，跳过已知曲目并保留重复位置和权限', async () => {
    await store.updateLibraryDetail(8, 'playlist', { deferRemaining: true })
    await flush()
    assert.deepEqual(store.librarySongs.map(song => song.id), [1, 2])
    assert.equal(pages.length, 4)
    for (const page of [...pages].reverse()) page.finish()
    await flush()
    assert.equal(pages.length, 6)
    for (const page of pages.slice(4)) page.finish()
    assert.ok(await store.waitForPlaylistHydration(8))
    assert.deepEqual(store.librarySongs.map(song => song.id), ids)
    assert.equal(store.librarySongs[2].reason, '付费专辑')
    assert.equal(store.librarySongs[3].name, '原曲4')
    assert.equal(store.librarySongs[302].name, '原曲303')
    assert.ok(!pages.flatMap(page => page.requested).some(id => [1, 2, 4, 303].includes(id)))
    const cached = store.detailCache['playlist:8']
    assert.equal(cached.searchIndexById, store.searchIndexById)
    store.resetSearchIndex()
    assert.ok(store.restoreLibraryDetailFromCache(8, 'playlist'))
    assert.ok(store.getSongSearchText(store.librarySongs[2]).includes('分页3'))
    assert.equal(pages.length, 6)
  })

  await t.test('直接采用同步拿到的详情，分页去重并保留重复位置、权限和搜索文本', async () => {
    pages.length = 0
    const before = detailRequests
    const detailResult = {
      playlist: {
        id: 10, trackIds: [5, 9, '9', 6].map(id => ({ id })),
        tracks: [{ id: 5, name: 'AAA' }, { id: 6, name: 'BBB' }],
      },
      privileges: [{ id: 6, fee: 4 }],
    }
    await store.updatePlaylistDetail(10, { detailResult, deferRemaining: true, silent: true })
    await flush()
    assert.equal(detailRequests, before)
    assert.equal(pages.length, 1)
    assert.deepEqual(pages[0].requested, [9])
    pages[0].finish()
    assert.ok(await store.waitForPlaylistHydration(10))
    assert.deepEqual(store.librarySongs.map(song => song.id), [5, 9, 9, 6])
    assert.equal(store.librarySongs[3].reason, '付费专辑')
    assert.equal(store.getSongSearchText({ id: 6 }), 'bbb')
  })

  await t.test('排序每首只取一次字段，缺失项置尾，搜索保留排序后的队列位置', async () => {
    const { createSortedSongEntries } = await server.ssrLoadModule('/src/utils/songSort.js')
    const { normalizeSongFilterKeyword } = await server.ssrLoadModule('/src/utils/songFilter.js')
    const songs = ['B10', '  b2 ', 'b2', '', 'A'].map((name, i) => ({ name, id: i + 1 }))
    let reads = 0
    const entries = createSortedSongEntries(songs, 'artist-desc', {
      getArtist(song) { reads++; return song.name },
    })
    assert.equal(reads, songs.length)
    assert.deepEqual(entries.map(entry => entry.sourceIndex), [0, 1, 2, 4, 3])
    store.indexLibrarySongs(songs)
    const keyword = normalizeSongFilterKeyword(' A ')
    const filtered = entries.filter(({ song }) => store.getSongSearchText(song).includes(keyword))
    assert.deepEqual(filtered.map(entry => [entry.sourceIndex, entry.queueIndex]), [[4, 3]])
    const times = [10, 0, -5, 5, null]
    for (const order of ['asc', 'desc']) {
      const sorted = createSortedSongEntries(songs, 'time-' + order, { getTime: song => times[song.id - 1] })
      assert.deepEqual(sorted.map(entry => entry.sourceIndex), order === 'asc' ? [3, 0, 1, 2, 4] : [0, 3, 1, 2, 4])
    }
    assert.deepEqual(createSortedSongEntries(songs, 'default').map(entry => entry.song), songs)
  })

  await t.test('离开歌单后不再请求新页，迟到的结果不覆盖当前内容', async () => {
    pages.length = 0
    await store.updateLibraryDetail(9, 'playlist', { deferRemaining: true })
    await flush()
    const pending = store.playlistHydrationPromise
    store.cancelLibraryDetailLoad()
    store.librarySongs = [{ id: 1001 }]
    for (const page of pages) page.finish()
    await pending
    assert.equal(pages.length, 4)
    assert.deepEqual(store.librarySongs, [{ id: 1001 }])
  })
})
