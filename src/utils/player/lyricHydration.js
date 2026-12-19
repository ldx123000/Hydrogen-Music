import { storeToRefs } from 'pinia'
import pinia from '../../store/pinia'
import { usePlayerStore } from '../../store/playerStore'
import { getCloudFileId } from '../../store/cloudStore'
import { isSirenSong } from '../siren'
import { getPrefetchedSongAssets, loadLocalSongAssets } from './assetPrefetch'
import { getLyricWithCloudFallback, isCloudDiskSong, markCloudDiskSong } from './lyricFallback'
import { createEmptyLyric, hasUsableLyricPayload } from './lyricPayload'
import { normalizeQueueSong } from './queueSong'
import { getSirenLyricPayload } from './trackResolver'

const playerStore = usePlayerStore(pinia)
const {
    songList,
    shuffledList,
    songId,
    playerChangeSong,
    lyric,
    lyricsObjArr,
    lyricShow,
    widgetState,
    localBase64Img,
    currentLyricIndex,
} = storeToRefs(playerStore)

function normalizeSongId(value) {
    return value === undefined || value === null || value === '' ? '' : String(value)
}

export function createLyricHydrationController({ getCurrentSong, scheduleNextSongAssetPrefetch }) {
    let lyricLoadToken = 0
    let activeRemoteLyricFetch = null
    let pendingCurrentCloudLyricRetrySongId = ''

    function createLyricLoadRequest(targetSongId) {
        return {
            token: ++lyricLoadToken,
            targetSongId: normalizeSongId(targetSongId),
        }
    }

    function isActiveLyricLoadRequest(request) {
        if (!request) return false
        return request.token === lyricLoadToken
            && normalizeSongId(songId.value) === request.targetSongId
    }

    function getActiveRemoteLyricFetchSongId() {
        return normalizeSongId(activeRemoteLyricFetch?.songId)
    }

    function shouldRetryCurrentCloudLyricAfterPending(targetSongId) {
        const normalizedTargetSongId = normalizeSongId(targetSongId)
        return !!normalizedTargetSongId
            && pendingCurrentCloudLyricRetrySongId === normalizedTargetSongId
            && normalizeSongId(songId.value) === normalizedTargetSongId
    }

    function consumePendingCurrentCloudLyricRetry(targetSongId) {
        if (!shouldRetryCurrentCloudLyricAfterPending(targetSongId)) return false
        pendingCurrentCloudLyricRetrySongId = ''
        return true
    }

    function restorePlayerLyricAfterSongChange() {
        if (widgetState.value || lyricShow.value) return
        lyricShow.value = true
        playerChangeSong.value = false
    }

    function hasPrefetchedLyric(assets, song = null) {
        if (!(assets?.hasLyric && assets.lyric && typeof assets.lyric === 'object')) return false
        if (isCloudDiskSong(song)) return hasUsableLyricPayload(assets.lyric)
        return true
    }

    function applyPrefetchedLyricForSong(song, targetSongId) {
        if (songId.value !== targetSongId) return false
        const assets = getPrefetchedSongAssets(song)
        if (!hasPrefetchedLyric(assets, song)) return false
        lyric.value = assets.lyric
        restorePlayerLyricAfterSongChange()
        return true
    }

    function resetCurrentLyricState() {
        lyricLoadToken += 1
        lyric.value = null
        lyricsObjArr.value = null
        currentLyricIndex.value = -1
    }

    async function loadLocalAssetsForSong(song, targetSongId) {
        const request = createLyricLoadRequest(targetSongId)
        let result
        try {
            result = await loadLocalSongAssets(song)
        } catch (error) {
            console.warn('读取本地封面和歌词失败:', error)
        }
        if (!isActiveLyricLoadRequest(request)) return false
        localBase64Img.value = result?.localCover || null
        lyric.value = result?.lyric || createEmptyLyric()
        restorePlayerLyricAfterSongChange()
        if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('mediaSession:updateArtwork'))
        }
        return true
    }

    async function loadSirenLyricForSong(song, targetSongId, lyricUrl = song?.lyricUrl) {
        if (applyPrefetchedLyricForSong(song, targetSongId)) return true

        const lyricRequest = createLyricLoadRequest(targetSongId)
        try {
            const sirenLyric = await getSirenLyricPayload(lyricUrl)
            if (!isActiveLyricLoadRequest(lyricRequest)) return false
            lyric.value = sirenLyric
            restorePlayerLyricAfterSongChange()
            return true
        } catch (error) {
            console.error('加载塞壬歌词失败:', error)
            if (!isActiveLyricLoadRequest(lyricRequest)) return false
            lyric.value = createEmptyLyric()
            restorePlayerLyricAfterSongChange()
            return false
        }
    }

    async function loadRemoteLyricForSong(song, targetSongId, emptyFallback = false) {
        const lyricRequest = createLyricLoadRequest(targetSongId)
        const normalizedTargetSongId = lyricRequest.targetSongId
        const lyricFetchPromise = getLyricWithCloudFallback(song || targetSongId)
        activeRemoteLyricFetch = {
            songId: normalizedTargetSongId,
            promise: lyricFetchPromise,
        }
        try {
            const songLyric = await lyricFetchPromise
            if (!isActiveLyricLoadRequest(lyricRequest)) return false
            lyric.value = emptyFallback ? (songLyric || createEmptyLyric()) : songLyric
            restorePlayerLyricAfterSongChange()
            return true
        } catch (error) {
            console.warn('获取歌词失败:', error)
            if (!isActiveLyricLoadRequest(lyricRequest)) return false
            lyric.value = createEmptyLyric()
            restorePlayerLyricAfterSongChange()
            return false
        } finally {
            if (activeRemoteLyricFetch?.promise === lyricFetchPromise) {
                activeRemoteLyricFetch = null
            }

            if (
                consumePendingCurrentCloudLyricRetry(normalizedTargetSongId)
                && normalizeSongId(songId.value) === normalizedTargetSongId
                && !hasUsableLyricPayload(lyric.value)
            ) {
                const currentSong = getCurrentSong()
                if (currentSong && isCloudDiskSong(currentSong)) {
                    setTimeout(() => {
                        if (normalizeSongId(songId.value) !== normalizedTargetSongId) return
                        if (hasUsableLyricPayload(lyric.value)) return
                        void loadRemoteLyricForSong(currentSong, songId.value, true)
                    }, 0)
                }
            }
        }
    }

    function hydrateSongAssets(song, targetSongId, options = {}) {
        if (options.resetLyric !== false) resetCurrentLyricState()
        if (!song) return Promise.resolve(false)

        if (song.type === 'local') return loadLocalAssetsForSong(song, targetSongId)
        if (isSirenSong(song)) return loadSirenLyricForSong(song, targetSongId, options.lyricUrl)
        if (applyPrefetchedLyricForSong(song, targetSongId)) return Promise.resolve(true)
        return loadRemoteLyricForSong(song, targetSongId, options.emptyFallback === true)
    }

    async function refreshCurrentCloudLyricAfterSync(syncedIds) {
        const currentSong = getCurrentSong()
        const currentSongId = normalizeSongId(songId.value || currentSong?.id)
        if (!currentSongId || !syncedIds.has(currentSongId) || !isCloudDiskSong(currentSong)) return false
        if (hasUsableLyricPayload(lyric.value)) return false
        if (getActiveRemoteLyricFetchSongId() === currentSongId) {
            pendingCurrentCloudLyricRetrySongId = currentSongId
            return false
        }

        return loadRemoteLyricForSong(currentSong, songId.value, true)
    }

    async function syncCloudDiskSongsFromItems(cloudItems, options = {}) {
        if (!Array.isArray(cloudItems) || !cloudItems.length) return false
        const songs = songList.value || []
        const shuffled = shuffledList.value || []
        if (!songs.some(isCloudDiskSong) && !shuffled.some(isCloudDiskSong)) return false

        const files = new Map()
        const tracks = new Map()
        for (const item of cloudItems) {
            const id = normalizeSongId(item?.simpleSong?.id)
            if (!id) continue
            files.set(getCloudFileId(item), item)
            if (!tracks.has(id)) tracks.set(id, item)
        }

        const syncedIds = new Set()
        const updated = new Set()
        const syncList = list => {
            let changed = false
            for (const song of list) {
                if (!isCloudDiskSong(song)) continue
                const id = normalizeSongId(song.id)
                const item = song.hmCloudId ? files.get(String(song.hmCloudId)) : tracks.get(id)
                if (!item || normalizeSongId(item.simpleSong.id) !== id) continue
                if (!updated.has(song)) {
                    Object.assign(song, normalizeQueueSong(markCloudDiskSong(item.simpleSong, item)))
                    syncedIds.add(id)
                    updated.add(song)
                }
                changed = true
            }
            return changed
        }
        if (syncList(songs)) songList.value = songs.slice()
        if (syncList(shuffled)) shuffledList.value = shuffled.slice()
        if (syncedIds.size > 0) scheduleNextSongAssetPrefetch()

        if (options.refreshCurrentLyric === true) {
            await refreshCurrentCloudLyricAfterSync(syncedIds)
        }

        return syncedIds.size > 0
    }

    return {
        resetCurrentLyricState,
        hydrateSongAssets,
        syncCloudDiskSongsFromItems,
    }
}
