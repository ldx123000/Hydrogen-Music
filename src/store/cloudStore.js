import { defineStore } from "pinia";
import { getCloudDiskData } from "../api/cloud";
import { getSongDetail } from "../api/song";
import { mergeSongMetadata } from "../utils/songMetadata";
import { getSongCoverUrl } from "../utils/coverBackdrop";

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

function buildCloudDataSnapshot(result) {
    const cloudSongs = Array.isArray(result?.data) ? result.data : []
    return {
        count: Number(result?.count || 0),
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

function getCloudItemSong(item) {
    return item && typeof item === 'object' && item.simpleSong && typeof item.simpleSong === 'object'
        ? item.simpleSong
        : null
}

function getCloudSongId(song) {
    const id = song?.id
    return id === undefined || id === null || id === '' ? '' : String(id)
}

function hasCloudItemCover(item) {
    return !!getSongCoverUrl(getCloudItemSong(item))
}

async function hydrateCloudSongDetails(cloudSongs, token) {
    const ids = []
    const songsById = new Map()
    for (const item of cloudSongs) {
        if (hasCloudItemCover(item)) continue
        const song = getCloudItemSong(item)
        const songId = getCloudSongId(song)
        if (!song || !songId || songsById.has(songId)) continue
        ids.push(songId)
        songsById.set(songId, song)
    }

    for (let i = 0; i < ids.length; i += CLOUD_DETAIL_BATCH_SIZE) {
        if (token !== cloudRefreshToken) return
        const batchIds = ids.slice(i, i + CLOUD_DETAIL_BATCH_SIZE)
        try {
            const result = await getSongDetail(batchIds)
            const details = Array.isArray(result?.songs) ? result.songs : []
            details.forEach(detail => {
                const targetSong = songsById.get(String(detail?.id || ''))
                mergeSongMetadata(targetSong, detail)
            })
        } catch (error) {
            console.warn('补齐云盘歌曲详情失败:', error)
        }
    }
}

async function fetchCloudDataSnapshotData() {
    const token = cloudRefreshToken
    const result = await getCloudDiskData({
        limit: 500,
        offset: 0,
        timestamp: Date.now(),
    })

    const snapshot = buildCloudDataSnapshot(result)
    await hydrateCloudSongDetails(snapshot.cloudSongs, token)
    return snapshot
}

export const useCloudStore = defineStore('cloudStore', {
    state: () => {
        return {
            count: null,
            size: null,
            maxSize: null,
            cloudSongs: null,
            loadedUserId: null,
            loadedAt: 0,
        }
    },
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
            return applyCloudDataSnapshotToStore(this, userId, snapshot)
        },
        async fetchCloudDataSnapshot(userId) {
            const currentUserId = normalizeUserId(userId)
            if (!currentUserId) return null

            try {
                return await fetchCloudDataSnapshotData()
            } catch (error) {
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

            if (!options.force && hasCurrentUserData && maxAge > 0 && now - this.loadedAt < maxAge) {
                return true
            }

            if (!options.force && pendingCloudDataRequest && pendingCloudDataUserId === currentUserId) {
                return pendingCloudDataRequest
            }

            if (options.force || this.loadedUserId !== currentUserId) {
                clearCloudDataState(this)
            }

            const requestToken = ++cloudRefreshToken

            const request = fetchCloudDataSnapshotData().then(snapshot => {
                if (requestToken !== cloudRefreshToken) return false

                return applyCloudDataSnapshotToStore(this, currentUserId, snapshot)
            }).catch(error => {
                if (requestToken !== cloudRefreshToken) return false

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
        }
    },
})
