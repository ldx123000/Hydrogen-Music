import { defineStore } from 'pinia'
import { useUserStore } from './userStore'
import { getCloudDiskData } from '../api/cloud'
import { getSongDetail } from '../api/song'
import { mergeSongMetadata } from '../utils/songMetadata'
import { getSongCoverUrl } from '../utils/coverBackdrop'
import { loadLibraryPages } from '../utils/libraryPages'

const BYTES_PER_GB = 1024 * 1024 * 1024
const CLOUD_DETAIL_BATCH_SIZE = 100
let cloudRefreshToken = 0
let pendingCloudDataRequest = null
let pendingCloudDataUserId = null

function normalizeUserId(userId) {
    if (userId == null || userId === '') return null
    return String(userId)
}

function clearPendingRequest() {
    pendingCloudDataRequest = null
    pendingCloudDataUserId = null
}

function clearCloudDataState(store) {
    store.count = null
    store.size = null
    store.maxSize = null
    store.cloudSongs = null
    store.loadedUserId = null
    store.loadedAt = 0
}

function buildCloudDataSnapshot(result, cloudSongs) {
    return {
        count: Number(result?.count ?? cloudSongs.length),
        size: Number(((Number(result?.size) || 0) / BYTES_PER_GB).toFixed(1)),
        maxSize: Number(Number(result?.maxSize || 0) / BYTES_PER_GB),
        cloudSongs,
        loadedAt: Date.now(),
    }
}

function applyCloudDataSnapshotToStore(store, userId, snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return false

    store.count = snapshot.count
    store.size = snapshot.size
    store.maxSize = snapshot.maxSize
    store.cloudSongs = Array.isArray(snapshot.cloudSongs) ? snapshot.cloudSongs : []
    store.loadedUserId = normalizeUserId(userId)
    store.loadedAt = Number(snapshot.loadedAt || Date.now())
    return true
}

function hasCloudDataForUser(store, userId) {
    const normalizedUserId = normalizeUserId(userId)
    return !!normalizedUserId
        && store.loadedUserId === normalizedUserId
        && Array.isArray(store.cloudSongs)
}

// 同一匹配曲目可以对应多个云盘文件。文件操作按云盘 ID，音乐详情按曲目 ID。
export function getCloudFileId(item) {
    return String(item?.songId?.id ?? item?.songId ?? item?.id ?? item?.simpleSong?.id ?? '')
}

async function hydrateCloudSongDetails(cloudSongs, isStillActive) {
    const songsById = new Map()
    for (const item of cloudSongs) {
        const song = item?.simpleSong
        if (song?.id == null || getSongCoverUrl(song)) continue
        const id = String(song.id)
        if (!songsById.has(id)) songsById.set(id, [])
        songsById.get(id).push(song)
    }
    const ids = [...songsById.keys()]
    for (let i = 0; i < ids.length; i += CLOUD_DETAIL_BATCH_SIZE) {
        if (!isStillActive()) return
        const batchIds = ids.slice(i, i + CLOUD_DETAIL_BATCH_SIZE)
        try {
            const result = await getSongDetail(batchIds)
            if (!isStillActive()) return
            const details = Array.isArray(result?.songs) ? result.songs : []
            for (const detail of details) {
                const matches = songsById.get(String(detail?.id))
                if (matches) for (const song of matches) mergeSongMetadata(song, detail)
            }
        } catch (error) {
            console.warn('补齐云盘歌曲详情失败:', error)
        }
    }
}

async function fetchCloudDataSnapshotData(isStillActive) {
    let firstPage
    const fetchPage = async params => {
        const result = await getCloudDiskData({ ...params, timestamp: Date.now() })
        if (!params.offset) firstPage = result
        return result
    }
    const songs = await loadLibraryPages(fetchPage, isStillActive, {
        limit: 500,
        getId: item => getCloudFileId(item) || item?.fileName,
    })
    if (!songs || !isStillActive()) return null
    await hydrateCloudSongDetails(songs, isStillActive)
    return isStillActive() ? buildCloudDataSnapshot(firstPage, songs) : null
}

export const useCloudStore = defineStore('cloudStore', {
    state: () => ({
        count: null,
        size: null,
        maxSize: null,
        cloudSongs: null,
        loadedUserId: null,
        loadedAt: 0,
    }),
    getters: {
        // 按曲目 ID 和云盘 ID 查找；多个文件匹配时保持原列表第一项优先。
        itemsByTrackId(state) {
            const index = new Map()
            for (const item of state.cloudSongs || []) {
                for (const id of [item?.simpleSong?.id, item?.songId]) {
                    const key = String((typeof id === 'object' ? id?.id : id) ?? '')
                    if (key && !index.has(key)) index.set(key, item)
                }
            }
            return index
        },
    },
    actions: {
        resetAccountState() {
            cloudRefreshToken += 1
            clearPendingRequest()
            clearCloudDataState(this)
        },
        applyCloudDataSnapshot(userId, snapshot) {
            if (snapshot?.requestToken !== cloudRefreshToken || snapshot.userId !== normalizeUserId(userId)) return false
            return applyCloudDataSnapshotToStore(this, userId, snapshot)
        },
        async fetchCloudDataSnapshot(userId, signal) {
            const currentUserId = normalizeUserId(userId)
            const userStore = useUserStore()
            if (!currentUserId || userStore.localOnlyMode) return null

            // 上传后的快照和普通刷新使用同一版本，避免迟到的列表覆盖新状态。
            const requestToken = ++cloudRefreshToken
            clearPendingRequest()
            const isActive = () => !userStore.localOnlyMode && !signal?.aborted && requestToken === cloudRefreshToken
            try {
                const snapshot = await fetchCloudDataSnapshotData(isActive)
                return snapshot && isActive() ? { ...snapshot, requestToken, userId: currentUserId } : null
            } catch (error) {
                if (!isActive()) return null
                console.error('获取云盘数据失败:', error)
                return null
            }
        },
        async refreshCloudData(userId, options = {}) {
            const currentUserId = normalizeUserId(userId)
            const maxAge = Number(options.maxAge || 0)
            const now = Date.now()
            const hasCurrentUserData = hasCloudDataForUser(this, currentUserId)

            if (!currentUserId) {
                this.resetAccountState()
                return false
            }
            const userStore = useUserStore()
            if (userStore.localOnlyMode) return false

            if (!options.force && pendingCloudDataRequest && pendingCloudDataUserId === currentUserId) {
                return pendingCloudDataRequest
            }

            if (!options.force && hasCurrentUserData && maxAge > 0 && now - this.loadedAt < maxAge) {
                return true
            }

            if (this.loadedUserId !== currentUserId) {
                clearCloudDataState(this)
            }

            const requestToken = ++cloudRefreshToken

            const isActive = () => !userStore.localOnlyMode && requestToken === cloudRefreshToken
            const request = fetchCloudDataSnapshotData(isActive).then(snapshot => {
                if (!isActive()) return false
                return applyCloudDataSnapshotToStore(this, currentUserId, snapshot)
            }).catch(error => {
                if (!isActive()) return false

                console.error('获取云盘数据失败:', error)
                if (!hasCurrentUserData) {
                    clearCloudDataState(this)
                }
                return false
            }).finally(() => {
                if (pendingCloudDataRequest === request) {
                    clearPendingRequest()
                }
            })

            pendingCloudDataRequest = request
            pendingCloudDataUserId = currentUserId
            return request
        },
    },
})
