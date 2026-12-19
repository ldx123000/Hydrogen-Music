import { defineStore } from 'pinia'
import { getSirenAlbumDetail, getSirenAlbums, getSirenSong } from '../api/siren'
import { normalizeSirenAlbum, normalizeSirenAlbumDetail, getSirenSourceId } from '../utils/siren'

const DURATION_CACHE_KEY = 'siren_song_durations'
const PRELOADED_ALBUMS_KEY = 'siren_preloaded_albums'
const DURATION_FETCH_CONCURRENCY = 4
let durations
let preloadedAlbums
let saveTimer
let unloadListenerBound = false
let albumListRequest
const albumRequests = new Map()
const durationTasks = new Map()

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

function getDurations() {
    if (durations) return durations
    try {
        const parsed = JSON.parse(localStorage.getItem(DURATION_CACHE_KEY) || '{}')
        durations = isPlainObject(parsed) ? parsed : {}
    } catch (error) {
        console.warn('读取塞壬歌曲时长失败:', error)
        durations = {}
    }
    return durations
}

function getPreloadedAlbums() {
    if (preloadedAlbums) return preloadedAlbums
    try {
        const parsed = JSON.parse(localStorage.getItem(PRELOADED_ALBUMS_KEY) || '[]')
        preloadedAlbums = new Set(Array.isArray(parsed) ? parsed.map(String) : [])
    } catch (_) {
        preloadedAlbums = new Set()
    }
    return preloadedAlbums
}

function saveDurations() {
    clearTimeout(saveTimer)
    saveTimer = null
    if (!durations) return
    try {
        localStorage.setItem(DURATION_CACHE_KEY, JSON.stringify(durations))
    } catch (error) {
        console.warn('保存塞壬歌曲时长失败:', error)
    }
}

function savePreloadedAlbums() {
    if (!preloadedAlbums) return
    try {
        localStorage.setItem(PRELOADED_ALBUMS_KEY, JSON.stringify([...preloadedAlbums]))
    } catch (_) {}
}

function scheduleSaveDurations() {
    if (!unloadListenerBound && typeof window !== 'undefined') {
        unloadListenerBound = true
        const flush = () => {
            if (saveTimer) saveDurations()
        }
        window.addEventListener('pagehide', flush)
        window.addEventListener('beforeunload', flush)
    }
    if (!saveTimer) saveTimer = setTimeout(saveDurations, 1000)
}

function getAudioDuration(url) {
    return new Promise(resolve => {
        const audio = new Audio()
        const finish = ms => {
            clearTimeout(timeout)
            audio.onloadedmetadata = audio.onerror = null
            audio.removeAttribute('src')
            audio.load()
            resolve(Number.isFinite(ms) && ms > 0 ? ms : null)
        }
        const timeout = setTimeout(() => finish(null), 15000)
        audio.preload = 'metadata'
        audio.onloadedmetadata = () => finish(Math.round(audio.duration * 1000))
        audio.onerror = () => finish(null)
        audio.src = url
    })
}

async function fillDurations(songs, isCurrent) {
    const cache = getDurations()
    const missing = []
    for (const song of songs) {
        if (song.duration && song.dt) continue
        const id = getSirenSourceId(song)
        if (!id) continue
        if (cache[id]) song.duration = song.dt = cache[id]
        else missing.push({ song, id })
    }

    let next = 0
    async function worker() {
        while (next < missing.length && isCurrent()) {
            const { song, id } = missing[next++]
            try {
                const detail = await getSirenSong(id)
                if (!isCurrent()) return
                const url = detail?.sourceUrl || song.streamUrl
                if (!url) continue
                if (detail?.sourceUrl) song.streamUrl = song.sourceUrl = url
                const ms = await getAudioDuration(url)
                if (!ms || !isCurrent()) continue
                song.duration = song.dt = cache[id] = ms
                scheduleSaveDurations()
            } catch (error) {
                console.warn('读取塞壬歌曲时长失败:', id, error)
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(missing.length, DURATION_FETCH_CONCURRENCY) }, worker))
    return songs.every(song => Boolean(song.duration && song.dt))
}

export const useSirenStore = defineStore('sirenStore', {
    state: () => ({
        albums: [],
        albumsLoading: false,
        albumsError: '',
        albumDetailsById: {},
        albumLoadingById: {},
        albumErrorById: {},
        keyword: '',
    }),
    actions: {
        setKeyword(keyword) {
            this.keyword = String(keyword ?? '')
        },
        async ensureAlbums(force = false) {
            if (!force && albumListRequest) return albumListRequest
            if (!force && this.albums.length) return this.albums
            this.albumsLoading = true
            this.albumsError = ''
            const request = getSirenAlbums(force).then(albums => {
                if (albumListRequest === request) this.albums = albums.map(normalizeSirenAlbum)
                return this.albums
            }).catch(error => {
                if (albumListRequest === request) this.albumsError = error.message || '塞壬唱片专辑列表加载失败'
                return []
            }).finally(() => {
                if (albumListRequest !== request) return
                albumListRequest = null
                this.albumsLoading = false
            })
            albumListRequest = request
            return request
        },
        async ensureAlbumDetail(albumId, force = false) {
            const id = String(albumId || '').trim()
            if (!id) return null
            if (!force && albumRequests.has(id)) return albumRequests.get(id)
            if (!force && this.albumDetailsById[id]) return this.albumDetailsById[id]

            this.albumLoadingById[id] = true
            this.albumErrorById[id] = ''
            const request = getSirenAlbumDetail(id, { force }).then(detail => {
                if (albumRequests.get(id) !== request) return this.albumDetailsById[id] || null
                this.albumDetailsById[id] = normalizeSirenAlbumDetail(detail)
                // 修改 Pinia 中的歌曲即可触发更新，无需反复复制所有专辑。
                const album = this.albumDetailsById[id]
                const task = fillDurations(album.songs, () => this.albumDetailsById[id] === album)
                    .then(allResolved => {
                        if (allResolved && album.songs.length > 0) {
                            getPreloadedAlbums().add(id)
                            savePreloadedAlbums()
                        }
                    })
                    .finally(() => {
                        if (durationTasks.get(id) === task) durationTasks.delete(id)
                    })
                durationTasks.set(id, task)
                return album
            }).catch(error => {
                if (albumRequests.get(id) === request) this.albumErrorById[id] = error.message || '塞壬唱片专辑详情加载失败'
                return null
            }).finally(() => {
                if (albumRequests.get(id) !== request) return
                albumRequests.delete(id)
                this.albumLoadingById[id] = false
            })
            albumRequests.set(id, request)
            return request
        },
        async preloadAllDurations(shouldContinue = () => true) {
            const albums = await this.ensureAlbums()
            const completedAlbums = getPreloadedAlbums()
            for (const album of albums) {
                if (!shouldContinue()) break
                if (!album.id || completedAlbums.has(String(album.id))) continue
                await this.ensureAlbumDetail(album.id)
                await durationTasks.get(album.id)
            }
            if (saveTimer) saveDurations()
        },
    },
})
