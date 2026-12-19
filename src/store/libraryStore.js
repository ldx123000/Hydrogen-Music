import { markRaw } from 'vue'
import { defineStore } from 'pinia'
import { getPlaylistDetail, getRecommendSongs, getHistoryRecommendSongsDetail, playlistDynamic } from '../api/playlist'
import { getAlbumDetail, albumDynamic } from '../api/album'
import { getArtistDetail, getArtistFansCount, getArtistTopSong, getArtistAlbum } from '../api/artist'
import { getArtistMV } from '../api/mv'
import { getSongDetail } from '../api/song'
import { getUserPlaylist, getUserPlaylistCount } from '../api/user'
import { useUserStore } from './userStore'
import { loadLibraryPages } from '../utils/libraryPages'
import { mapSongsPlayableStatus } from '../utils/songStatus'
import { buildAlbumSearchText, buildCloudSongSearchText, buildMVSearchText } from '../utils/songFilter'

const PLAYLIST_PAGE_SIZE = 100
const PLAYLIST_HYDRATION_CONCURRENCY = 4
const PLAYLIST_OVERVIEW_COUNT_FIELDS = ['trackCount', 'size']

const createPlaylistHydrationState = ({ id = null, total = 0, loaded = 0, status = 'idle', nextOffset = 0 } = {}) => ({
    id,
    total,
    loaded,
    status,
    nextOffset,
})

const createSearchIndexState = () => markRaw({
    songs: {},
    albums: {},
    mvs: {},
})

const getSearchEntryKey = (entry, fallbackKey = '0') => String(entry?.id ?? fallbackKey)
const isBlankValue = value => value == null || value === ''
const normalizeOptionalId = id => isBlankValue(id) ? '' : String(id)
const getLibraryDetailCacheKey = (id, routerName) => {
    const normalizedName = String(routerName || '')
    const normalizedId = normalizeOptionalId(id)
    if (!normalizedName || !normalizedId) return ''
    return `${normalizedName}:${normalizedId}`
}

const trimRecordMap = (records, limit, fallbackLimit) => {
    if (!records || typeof records !== 'object') return markRaw({})

    const parsedLimit = Number(limit)
    const safeLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.floor(parsedLimit) : fallbackLimit
    const entries = Object.entries(records)
    if (entries.length <= safeLimit) return records

    entries.sort((a, b) => Number(a?.[1]?.updatedAt || 0) - Number(b?.[1]?.updatedAt || 0))
    const nextRecords = { ...records }
    const deleteCount = entries.length - safeLimit
    for (let i = 0; i < deleteCount; i++) {
        delete nextRecords[entries[i][0]]
    }
    return markRaw(nextRecords)
}

const createLibraryDetailToken = key => `${key}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

function mapDetailSongs(songs = [], privileges = []) {
    if (!Array.isArray(songs) || songs.length === 0) return []
    const privilegeList = Array.isArray(privileges) && privileges.length > 0
        ? (() => {
            const byId = new Map(privileges.map(item => [String(item?.id ?? ''), item]))
            return songs.map(song => byId.get(String(song?.id ?? '')))
        })()
        : []
    const mapped = mapSongsPlayableStatus(songs, privilegeList) || []
    return mapped.map(song => (song && typeof song === 'object' ? markRaw(song) : song))
}

function indexPlaylistSongs(songs, privileges = []) {
    const playable = mapDetailSongs(songs, privileges)
    return new Map(playable.map(song => [String(song.id), song]))
}

async function loadPlaylistSongs(trackIds, options, knownSongs) {
    const missingIds = new Set()
    for (const { id } of trackIds) {
        if (!knownSongs.has(String(id))) missingIds.add(String(id))
    }
    // 只为本页缺少的歌曲建索引，所有分页共享只读的已知歌曲表。
    let fetched
    if (missingIds.size) {
        const result = await getSongDetail([...missingIds], options)
        fetched = indexPlaylistSongs(result?.songs || [], result?.privileges || [])
    }
    return trackIds.map(({ id }) => knownSongs.get(String(id)) || fetched?.get(String(id))).filter(Boolean)
}

const searchLookup = (section, buildText) => state => {
    const index = state.searchIndexById[section]
    return (entry, fallbackKey) => index[getSearchEntryKey(entry, fallbackKey)] || buildText(entry)
}

let recommendRequestToken = 0
let recommendPlaybackToken = 0

export const useLibraryStore = defineStore('libraryStore', {
    state: () => ({
        listType1: 0,
        listType2: 0,
        artistPageType: 0,
        libraryList: null,
        libraryListAlbum: null,
        libraryListAritist: null,
        playlistCount: null,
        playlistUserCreated: null,
        playlistUserSub: null,
        playlistOverviewVersion: 0,
        playlistOverviewRequest: null,
        playlistOverviewLoadedKey: null,
        playlistOverviewRefreshSilent: false,
        libraryInfo: null,
        lastLibraryRoute: null,
        lastLibraryScrollTop: 0,
        restoreLibraryScrollOnActivate: false,
        detailScrollMemory: markRaw({}),
        detailScrollMemoryLimit: 100,
        detailCache: markRaw({}),
        detailCacheLimit: 20,
        playlistHydration: createPlaylistHydrationState(),
        libraryDetailToken: null,
        playlistHydrationPromise: null,
        librarySongs: null,
        recommendSongs: [],
        pendingSubscriptions: markRaw(new Set()),
        libraryAlbum: null,
        libraryMV: null,
        searchIndexById: createSearchIndexState(),
        libraryDetailKey: '',
        libraryDetailStatus: 'idle',
        playlistDynamicStatus: 'idle',
    }),
    getters: {
        activePlaylist: state => state.libraryDetailToken && state.libraryDetailKey === `playlist:${state.libraryInfo?.id}`
            ? state.libraryInfo : null,
        getSongSearchText: searchLookup('songs', buildCloudSongSearchText),
        getAlbumSearchText: searchLookup('albums', buildAlbumSearchText),
        getMVSearchText: searchLookup('mvs', buildMVSearchText),
    },
    actions: {
        changeLibraryList(type) {
            if (type == 0) this.libraryList = this.playlistUserCreated
            else if (type == 1) this.libraryList = this.playlistUserSub
        },
        loadPlaylistOverview(options = {}) {
            const userStore = useUserStore()
            const uid = normalizeOptionalId(userStore.user?.userId)
            if (!uid || userStore.localOnlyMode) return false
            const version = this.playlistOverviewVersion
            const key = `${uid}:${version}`
            const pending = this.playlistOverviewRequest
            if (pending?.key === key) return pending.promise
            if (options.reuse && this.playlistUserCreated && this.playlistOverviewLoadedKey === key) return true

            // 侧栏和添加到歌单弹窗共用在途请求，切换账号或歌单有变动时丢弃旧结果。
            const request = markRaw({ key })
            this.playlistOverviewRequest = request
            const isActive = () => this.playlistOverviewRequest === request && this.playlistOverviewVersion === version
                && normalizeOptionalId(userStore.user?.userId) === uid && !userStore.localOnlyMode
            const fetchPage = page => getUserPlaylist({ uid, ...page, timestamp: Date.now() }, options)
            request.promise = Promise.all([
                getUserPlaylistCount(options),
                loadLibraryPages(fetchPage, isActive, { limit: 500 }),
            ]).then(([count, list]) => {
                if (!isActive() || !list) return false
                const created = Number(count?.createdPlaylistCount)
                const subscribed = Number(count?.subPlaylistCount)
                if ((count?.code != null && count.code != 200) || !Number.isInteger(created) || created < 0
                    || !Number.isInteger(subscribed) || subscribed < 0) {
                    throw new Error('未获取到歌单数量')
                }
                this.playlistCount = count
                this.playlistUserCreated = list.slice(0, created)
                this.playlistUserSub = list.slice(created, created + subscribed)
                this.playlistOverviewLoadedKey = key
                return true
            }).finally(() => {
                if (this.playlistOverviewRequest === request) this.playlistOverviewRequest = null
            })
            return request.promise
        },
        markPlaylistOverviewStale({ silent = false } = {}) {
            this.playlistOverviewRefreshSilent = silent
            this.playlistOverviewVersion += 1
        },
        updatePlaylistOverviewTrackCount(playlistId, delta) {
            const change = Number(delta)
            if (!Number.isFinite(change) || !change) return
            this.applyPlaylistTrackCount(playlistId, count => Math.max(0, Number(count) + change))
        },
        setPlaylistOverviewTrackCount(playlistId, trackCount) {
            const count = Math.max(0, Number(trackCount))
            if (Number.isFinite(count)) this.applyPlaylistTrackCount(playlistId, () => count)
        },
        applyPlaylistTrackCount(playlistId, resolveCount) {
            const id = normalizeOptionalId(playlistId)
            if (!id) return
            const matches = item => normalizeOptionalId(item?.id) === id
            const updateItem = item => {
                let next = item
                for (const key of PLAYLIST_OVERVIEW_COUNT_FIELDS) {
                    if (isBlankValue(item[key])) continue
                    const count = resolveCount(item[key])
                    if (!Number.isFinite(count) || count === item[key]) continue
                    if (next === item) next = { ...item }
                    next[key] = count
                }
                return next
            }

            // 侧栏和歌单缓存可能共享数组，只更新一次并保留引用关系。
            const lists = new Set([this.playlistUserCreated, this.playlistUserSub])
            if (this.listType1 == 0) lists.add(this.libraryList)
            for (const list of lists) {
                if (!Array.isArray(list)) continue
                const index = list.findIndex(matches)
                if (index !== -1) list[index] = updateItem(list[index])
            }
            if (matches(this.activePlaylist)) this.libraryInfo = updateItem(this.libraryInfo)
        },
        resetPlaylistHydration() {
            this.playlistHydration = createPlaylistHydrationState()
            this.playlistHydrationPromise = null
        },
        cancelLibraryDetailLoad() {
            this.libraryDetailToken = null
            this.playlistHydrationPromise = null
        },
        resetAccountState() {
            recommendRequestToken += 1
            recommendPlaybackToken += 1
            this.recommendSongs = []
            this.pendingSubscriptions = markRaw(new Set())
            this.libraryList = null
            this.libraryListAlbum = null
            this.libraryListAritist = null
            this.playlistCount = null
            this.playlistUserCreated = null
            this.playlistUserSub = null
            this.playlistOverviewVersion = 0
            this.playlistOverviewRequest = null
            this.playlistOverviewLoadedKey = null
            this.playlistOverviewRefreshSilent = false
            this.libraryInfo = null
            this.lastLibraryRoute = null
            this.lastLibraryScrollTop = 0
            this.restoreLibraryScrollOnActivate = false
            this.detailScrollMemory = markRaw({})
            this.detailCache = markRaw({})
            this.librarySongs = null
            this.libraryAlbum = null
            this.libraryMV = null
            this.cancelLibraryDetailLoad()
            this.libraryDetailKey = ''
            this.libraryDetailStatus = 'idle'
            this.playlistDynamicStatus = 'idle'
            this.resetPlaylistHydration()
            this.resetSearchIndex()
        },
        resetSearchIndex(section = null) {
            if (!section) {
                this.searchIndexById = createSearchIndexState()
                return
            }
            this.searchIndexById = markRaw({
                ...this.searchIndexById,
                [section]: {},
            })
        },
        indexLibrarySongs(songs, { append = false } = {}) {
            const nextSongsIndex = append ? { ...(this.searchIndexById?.songs || {}) } : {}
            const targetSongs = Array.isArray(songs) ? songs : []
            targetSongs.forEach((song, index) => {
                nextSongsIndex[getSearchEntryKey(song, `song-${index}`)] = buildCloudSongSearchText(song)
            })
            this.searchIndexById = markRaw({
                ...this.searchIndexById,
                songs: nextSongsIndex,
            })
        },
        indexLibraryAlbums(albums) {
            const nextAlbumsIndex = {}
            const targetAlbums = Array.isArray(albums) ? albums : []
            targetAlbums.forEach((album, index) => {
                nextAlbumsIndex[getSearchEntryKey(album, `album-${index}`)] = buildAlbumSearchText(album)
            })
            this.searchIndexById = markRaw({
                ...this.searchIndexById,
                albums: nextAlbumsIndex,
            })
        },
        indexLibraryMVs(mvs) {
            const nextMvsIndex = {}
            const targetMvs = Array.isArray(mvs) ? mvs : []
            targetMvs.forEach((mv, index) => {
                nextMvsIndex[getSearchEntryKey(mv, `mv-${index}`)] = buildMVSearchText(mv)
            })
            this.searchIndexById = markRaw({
                ...this.searchIndexById,
                mvs: nextMvsIndex,
            })
        },
        trimDetailScrollMemory() {
            this.detailScrollMemory = trimRecordMap(this.detailScrollMemory, this.detailScrollMemoryLimit, 100)
        },
        saveDetailScroll(fullPath, top) {
            const targetPath = String(fullPath || '')
            if (!targetPath) return

            const parsedTop = Number(top)
            const normalizedTop = Number.isFinite(parsedTop) ? Math.max(0, parsedTop) : 0
            if (!this.detailScrollMemory || typeof this.detailScrollMemory !== 'object') {
                this.detailScrollMemory = markRaw({})
            }

            this.detailScrollMemory[targetPath] = {
                top: normalizedTop,
                updatedAt: Date.now(),
            }
            this.trimDetailScrollMemory()
        },
        getDetailScroll(fullPath) {
            const targetPath = String(fullPath || '')
            if (!targetPath) return null
            const record = this.detailScrollMemory?.[targetPath]
            if (!record) return null

            const parsedTop = Number(record.top)
            if (!Number.isFinite(parsedTop)) return null
            return Math.max(0, parsedTop)
        },
        trimDetailCache() {
            this.detailCache = trimRecordMap(this.detailCache, this.detailCacheLimit, 20)
        },
        invalidateLibraryDetailCache(id = null, routerName = null) {
            if (!this.detailCache || typeof this.detailCache !== 'object') {
                this.detailCache = markRaw({})
                return
            }

            const normalizedName = String(routerName || '')
            const normalizedId = normalizeOptionalId(id)

            if (normalizedName && normalizedId) {
                delete this.detailCache[getLibraryDetailCacheKey(normalizedId, normalizedName)]
            } else if (normalizedName) {
                const keyPrefix = `${normalizedName}:`
                Object.keys(this.detailCache).forEach(key => {
                    if (key.startsWith(keyPrefix)) delete this.detailCache[key]
                })
            } else if (normalizedId) {
                Object.keys(this.detailCache).forEach(key => {
                    if (key.endsWith(`:${normalizedId}`)) delete this.detailCache[key]
                })
            } else {
                this.detailCache = markRaw({})
                return
            }

            this.detailCache = markRaw({ ...this.detailCache })
        },
        invalidatePlaylistDetailCache(id = null) {
            this.invalidateLibraryDetailCache(id, 'playlist')

            const normalizedId = normalizeOptionalId(id)
            const hydrationId = String(this.playlistHydration?.id || '')
            if (!normalizedId || hydrationId === normalizedId) {
                this.cancelLibraryDetailLoad()
                this.resetPlaylistHydration()
            }
        },
        cacheCurrentLibraryDetail(id, routerName, extra = {}) {
            const key = getLibraryDetailCacheKey(id, routerName)
            if (key !== this.libraryDetailKey || this.libraryDetailStatus !== 'ready' || String(this.libraryInfo?.id) !== String(id)) return
            if (!this.detailCache || typeof this.detailCache !== 'object') this.detailCache = markRaw({})

            const existing = this.detailCache[key]
            this.detailCache[key] = markRaw({
                libraryInfo: this.libraryInfo,
                librarySongs: this.librarySongs,
                libraryAlbum: this.libraryAlbum,
                libraryMV: this.libraryMV,
                artistPageType: this.artistPageType,
                playlistDynamicStatus: this.playlistDynamicStatus,
                playlistHydration: { ...(this.playlistHydration || createPlaylistHydrationState()) },
                playlistPrivileges: extra.privileges ?? existing?.playlistPrivileges ?? null,
                // 索引更新时整段替换，缓存可以直接保留当前版本。
                searchIndexById: this.searchIndexById,
                updatedAt: Date.now(),
            })
            this.trimDetailCache()
        },
        restoreLibraryDetailFromCache(id, routerName) {
            const key = getLibraryDetailCacheKey(id, routerName)
            const cached = key ? this.detailCache?.[key] : null
            if (!cached?.libraryInfo) return false

            cached.updatedAt = Date.now()
            this.libraryInfo = cached.libraryInfo
            this.librarySongs = Array.isArray(cached.librarySongs) ? cached.librarySongs.slice() : cached.librarySongs
            this.libraryAlbum = cached.libraryAlbum
            this.libraryMV = cached.libraryMV
            this.artistPageType = Number.isInteger(cached.artistPageType) ? cached.artistPageType : 0
            this.searchIndexById = cached.searchIndexById
            this.libraryDetailStatus = 'ready'

            if (routerName === 'playlist') {
                this.playlistDynamicStatus = cached.playlistDynamicStatus
                if (this.playlistDynamicStatus !== 'ready') void this.updatePlaylistDynamic(id, this.libraryDetailToken)
                this.playlistHydration = { ...(cached.playlistHydration || createPlaylistHydrationState()) }
                this.resumePlaylistHydrationFromCache(id, cached.playlistPrivileges)
            } else {
                this.resetPlaylistHydration()
            }

            return true
        },
        async waitForPlaylistHydration(id) {
            const targetId = String(id)
            const token = this.libraryDetailToken
            if (String(this.playlistHydration.id) !== targetId) return false
            while (this.libraryDetailToken === token && this.playlistHydration.status === 'loading' && this.playlistHydrationPromise) {
                try {
                    await this.playlistHydrationPromise
                } catch (_) {
                    return false
                }
            }
            return this.libraryDetailToken === token && this.playlistHydration.status === 'completed'
        },
        async hydratePlaylistRemaining(trackIds, token, initialOffset, options, knownSongs) {
            const pageCount = Math.ceil((trackIds.length - initialOffset) / PLAYLIST_PAGE_SIZE)
            if (pageCount <= 0) return []
            const pages = []
            let cursor = 0
            const worker = async () => {
                while (cursor < pageCount && this.libraryDetailToken === token) {
                    const page = cursor++
                    const start = initialOffset + page * PLAYLIST_PAGE_SIZE
                    const ids = trackIds.slice(start, start + PLAYLIST_PAGE_SIZE)
                    try {
                        pages[page] = await loadPlaylistSongs(ids, options, knownSongs)
                    } catch (error) {
                        cursor = pageCount
                        throw error
                    }
                }
            }
            await Promise.all(Array.from({ length: Math.min(PLAYLIST_HYDRATION_CONCURRENCY, pageCount) }, worker))
            return this.libraryDetailToken === token ? pages.flat() : []
        },
        startPlaylistHydrationTask(playlistId, trackIds, token, initialOffset, options, knownSongs) {
            const hydrationTask = this.hydratePlaylistRemaining(trackIds, token, initialOffset, options, knownSongs)
                .then(remainingSongs => {
                    if (this.libraryDetailToken !== token) return
                    this.librarySongs.push(...remainingSongs)
                    this.indexLibrarySongs(remainingSongs, { append: true })
                    const loaded = this.librarySongs.length
                    this.setPlaylistOverviewTrackCount(playlistId, loaded)
                    this.playlistHydration = createPlaylistHydrationState({
                        id: playlistId, total: loaded, loaded, status: 'completed', nextOffset: trackIds.length,
                    })
                    this.cacheCurrentLibraryDetail(playlistId, 'playlist')
                })
                .catch(error => {
                    if (this.libraryDetailToken !== token) return
                    console.error('加载剩余歌曲失败:', error)
                    this.playlistHydration.status = 'failed'
                    this.cacheCurrentLibraryDetail(playlistId, 'playlist')
                })
                .finally(() => {
                    if (this.playlistHydrationPromise === hydrationTask) this.playlistHydrationPromise = null
                })
            this.playlistHydrationPromise = markRaw(hydrationTask)
            return hydrationTask
        },
        resumePlaylistHydrationFromCache(id, privileges = []) {
            const status = this.playlistHydration.status
            const trackIds = this.libraryInfo?.trackIds
            if (status !== 'loading' && status !== 'failed') return
            if (!Array.isArray(trackIds) || this.playlistHydration.nextOffset >= trackIds.length) {
                this.playlistHydration.status = 'completed'
                return
            }
            this.playlistHydration.status = 'loading'
            const knownSongs = indexPlaylistSongs(this.libraryInfo.tracks ?? [], privileges || [])
            this.startPlaylistHydrationTask(
                id,
                trackIds,
                this.libraryDetailToken,
                this.playlistHydration.nextOffset,
                {},
                knownSongs,
            )
        },
        async updateLibraryDetail(id, routerName, options = {}) {
            const { force = false, deferRemaining = false } = options
            const key = getLibraryDetailCacheKey(id, routerName)
            const preserveContent = options.preserveContent === true && this.libraryDetailKey === key && this.libraryDetailStatus === 'ready'
            const token = createLibraryDetailToken(key)
            this.libraryDetailToken = token
            this.libraryDetailKey = key
            this.resetPlaylistHydration()
            if (!preserveContent) this.playlistDynamicStatus = 'idle'
            if (!force && this.restoreLibraryDetailFromCache(id, routerName)) {
                if (!deferRemaining && this.playlistHydrationPromise) await this.playlistHydrationPromise
                return this.libraryDetailToken === token
            }

            const overview = routerName === 'playlist'
                ? [...(this.playlistUserCreated || []), ...(this.playlistUserSub || [])].find(item => String(item.id) === String(id))
                : null
            if (!preserveContent) {
                this.libraryInfo = overview ? { ...overview, followed: overview.subscribed } : null
                this.librarySongs = []
                this.libraryAlbum = null
                this.libraryMV = null
                this.artistPageType = 0
                this.libraryDetailStatus = 'loading'
                this.resetSearchIndex()
            }
            let cachedExtra
            try {
                if (routerName === 'playlist') {
                    const initialLoad = this.loadPlaylistDetail(id, token, { ...options, preserveContent })
                    // 复用同步结果时，剩余分页可能已启动，不能再用首屏任务覆盖它。
                    if (!this.playlistHydrationPromise) this.playlistHydrationPromise = markRaw(initialLoad)
                    cachedExtra = await initialLoad
                    if (this.libraryDetailToken === token && this.playlistHydrationPromise === initialLoad) this.playlistHydrationPromise = null
                }
                if (routerName === 'album') await this.updateAlbumDetail(id, token)
                if (routerName === 'artist') await this.updateArtistDetail(id, token)
                if (this.libraryDetailToken !== token) return false
                this.libraryDetailStatus = 'ready'
                this.cacheCurrentLibraryDetail(id, routerName, cachedExtra)
                if (!deferRemaining && this.playlistHydrationPromise) await this.playlistHydrationPromise
                return this.libraryDetailToken === token
            } catch (error) {
                if (this.libraryDetailToken !== token) return false
                this.libraryDetailStatus = 'failed'
                if (routerName === 'playlist') this.playlistHydration.status = 'failed'
                throw error
            }
        },
        updatePlaylistDetail(id, options = {}) {
            return this.updateLibraryDetail(id, 'playlist', { ...options, force: true, preserveContent: true })
        },
        async updatePlaylistDynamic(id, token = this.libraryDetailToken) {
            if (!this.libraryInfo) return
            this.playlistDynamicStatus = 'loading'
            const followed = this.libraryInfo.followed
            try {
                const result = await playlistDynamic(id)
                if (this.libraryDetailToken !== token || !this.libraryInfo) return
                if (this.libraryInfo.followed === followed) this.libraryInfo.followed = result.subscribed
                this.playlistDynamicStatus = 'ready'
                this.cacheCurrentLibraryDetail(id, 'playlist')
            } catch (error) {
                if (this.libraryDetailToken !== token) return
                console.error('加载歌单收藏状态失败:', error)
                this.playlistDynamicStatus = 'failed'
            }
        },
        async loadPlaylistDetail(id, token, { detailResult, ...options }) {
            const playlistId = String(id)
            this.playlistHydration = createPlaylistHydrationState({ id: playlistId, status: 'loading' })
            const result = detailResult ?? await getPlaylistDetail({ id: playlistId }, options)
            if (this.libraryDetailToken !== token) return
            const playlist = result?.playlist
            if (!playlist) throw new Error('playlist-detail-empty')
            const trackIds = Array.isArray(playlist.trackIds) ? playlist.trackIds : []
            playlist.followed = playlist.subscribed
            if (!options.preserveContent) {
                this.libraryInfo = playlist
                void this.updatePlaylistDynamic(playlistId, token)
            }
            this.playlistHydration.total = trackIds.length

            // 详情中的 tracks 可能已包含部分或全部歌曲，直接展示连续的已知前缀。
            const knownSongs = indexPlaylistSongs(playlist.tracks ?? [], result.privileges)
            let songs = []
            for (const track of trackIds) {
                const song = knownSongs.get(String(track.id))
                if (!song) break
                songs.push(song)
            }
            let nextOffset = songs.length
            if (!nextOffset && trackIds.length) {
                const firstIds = trackIds.slice(0, PLAYLIST_PAGE_SIZE)
                songs = await loadPlaylistSongs(firstIds, options, knownSongs)
                if (this.libraryDetailToken !== token) return
                nextOffset = firstIds.length
            }
            if (options.preserveContent) {
                this.libraryInfo = playlist
                void this.updatePlaylistDynamic(playlistId, token)
            }
            this.librarySongs = songs
            this.indexLibrarySongs(songs)
            this.setPlaylistOverviewTrackCount(playlistId, trackIds.length)
            this.playlistHydration = createPlaylistHydrationState({
                id: playlistId, total: trackIds.length, loaded: songs.length,
                nextOffset,
                status: nextOffset === trackIds.length ? 'completed' : 'loading',
            })
            if (nextOffset < trackIds.length) {
                this.startPlaylistHydrationTask(playlistId, trackIds, token, nextOffset, options, knownSongs)
            }
            return { privileges: result.privileges || null }
        },
        async updateAlbumDetail(id, token = this.libraryDetailToken) {
            const [albumDetail, dynamicResult] = await Promise.all([getAlbumDetail({ id }), albumDynamic(id)])
            if (this.libraryDetailToken !== token) return
            this.libraryInfo = albumDetail.album

            const albumCover = this.libraryInfo?.picUrl || this.libraryInfo?.blurPicUrl || null
            const songs = (albumDetail.songs || []).map((song = {}) => {
                if (!song.al) song.al = {}
                if (!song.al.picUrl && albumCover) song.al.picUrl = albumCover
                return song
            })
            this.librarySongs = mapDetailSongs(songs)
            this.indexLibrarySongs(this.librarySongs)
            if (this.libraryInfo) this.libraryInfo.followed = dynamicResult?.isSub
        },
        async updateArtistDetail(id, token = this.libraryDetailToken) {
            const [artistResult, fansResult] = await Promise.all([getArtistDetail({ id }), getArtistFansCount(id)])
            if (this.libraryDetailToken !== token) return
            artistResult.artist.follow = fansResult?.data
            artistResult.artist.followed = fansResult?.data?.follow
            this.libraryInfo = artistResult.artist

            const songIds = (artistResult.hotSongs || []).map(song => song.id).filter(Boolean)
            if (songIds.length === 0) {
                this.librarySongs = []
                this.indexLibrarySongs([])
                return
            }

            const songDetailResult = await getSongDetail(songIds)
            if (this.libraryDetailToken !== token) return

            this.librarySongs = mapDetailSongs(songDetailResult?.songs, songDetailResult?.privileges)
            this.indexLibrarySongs(this.librarySongs)
        },
        // 获取歌手热门歌曲前50首，并更新Store数据
        async updateArtistTopSong(id) {
            const token = this.libraryDetailToken
            const result = await getArtistTopSong({ id })
            if (this.libraryDetailToken !== token) return

            const songIds = (result?.songs || []).map(song => song.id).filter(Boolean)
            if (songIds.length === 0) {
                this.librarySongs = []
                this.indexLibrarySongs([])
                return
            }

            const songDetailResult = await getSongDetail(songIds)
            if (this.libraryDetailToken !== token) return

            this.librarySongs = mapDetailSongs(songDetailResult?.songs, songDetailResult?.privileges)
            this.indexLibrarySongs(this.librarySongs)
        },
        // 获取歌手专辑，并更新Store数据
        async updateArtistAlbum(id) {
            const token = this.libraryDetailToken
            const result = await getArtistAlbum({ id, limit: 500, offset: 0 })
            if (this.libraryDetailToken !== token) return
            this.libraryAlbum = (result?.hotAlbums || []).map(item => (item && typeof item === 'object' ? markRaw(item) : item))
            this.indexLibraryAlbums(this.libraryAlbum)
        },
        // 获取歌手MV，并更新Store数据
        async updateArtistsMV(id) {
            const token = this.libraryDetailToken
            const result = await getArtistMV({ id, limit: 500, offset: 0 })
            if (this.libraryDetailToken !== token) return
            this.libraryMV = (result?.mvs || []).map(item => (item && typeof item === 'object' ? markRaw(item) : item))
            this.indexLibraryMVs(this.libraryMV)
        },
        async loadRecommendSongsForPlayback() {
            const token = ++recommendPlaybackToken
            const result = await getRecommendSongs()
            if (token === recommendPlaybackToken) return mapDetailSongs(result?.data?.dailySongs || [])
        },
        async updateRecommendSongs(date) {
            const token = ++recommendRequestToken
            const result = await (date ? getHistoryRecommendSongsDetail({ date }) : getRecommendSongs())
            if (token !== recommendRequestToken) return
            const songs = date ? result?.data?.songs || result?.data?.dailySongs || result?.songs : result?.data?.dailySongs
            this.recommendSongs = mapDetailSongs(songs || [])
        },
    },
})
