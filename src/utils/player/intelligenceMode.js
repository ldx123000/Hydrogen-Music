import { storeToRefs } from 'pinia'
import pinia from '../../store/pinia'
import { useUserStore } from '../../store/userStore'
import { usePlayerStore } from '../../store/playerStore'
import { useLibraryStore } from '../../store/libraryStore'
import { getIntelligenceList, getPlaylistAll } from '../../api/playlist'
import { noticeOpen } from '../dialog'
import { normalizeQueueSongs } from './queueSong'

const userStore = useUserStore(pinia)
const playerStore = usePlayerStore(pinia)
const libraryStore = useLibraryStore(pinia)
const { songList, listInfo, songId } = storeToRefs(playerStore)

const INTELLIGENCE_RECOMMENDATION_CACHE_MS = 2 * 60 * 1000

export function createIntelligenceController({
    applyPlayMode,
    addToList,
    setId,
    addSong,
    savePlaylist,
    scheduleNextSongAssetPrefetch,
}) {
    let intelligenceModeLoading = false
    let intelligenceSourceSnapshot = null
    let intelligenceRecommendationCache = null

    function isFavoritePlaylistPlaybackContext() {
        const favoritePlaylistId = userStore.favoritePlaylistId
        const currentListType = String(listInfo.value?.type || '').replace(/^~/, '')
        return !!favoritePlaylistId
            && currentListType === 'playlist'
            && String(listInfo.value?.id ?? '') === String(favoritePlaylistId)
    }

    async function playIntelligenceList(list, listMeta = null, options = {}) {
        const normalizedList = normalizeQueueSongs(list)
        if (normalizedList.length == 0) return false

        // 心动模式的顺序由服务端编排，不能再套用普通随机播放。
        applyPlayMode(0, { inFM: false })
        addToList('intelligence', normalizedList, listMeta, { normalized: true, persist: false })

        const preservedIndex = options.preserveCurrent === true
            ? normalizedList.findIndex(song => String(song?.id ?? '') === String(songId.value ?? ''))
            : -1
        if (preservedIndex >= 0) {
            setId(songId.value, preservedIndex)
            savePlaylist()
            scheduleNextSongAssetPrefetch()
            return true
        }

        addSong(normalizedList[0].id, 0, true)
        savePlaylist()
        return true
    }

    async function resolveFavoritePlaylistSongs(playlistId) {
        const normalizedPlaylistId = String(playlistId || '')
        if (!normalizedPlaylistId) return []

        const snapshotSongs = intelligenceSourceSnapshot
            && String(intelligenceSourceSnapshot.playlistId || '') === normalizedPlaylistId
            && Array.isArray(intelligenceSourceSnapshot.songs)
            ? intelligenceSourceSnapshot.songs
            : null
        const sourceSongs = snapshotSongs || libraryStore.detailCache?.[`playlist:${normalizedPlaylistId}`]?.librarySongs

        if (Array.isArray(sourceSongs) && sourceSongs.length > 0) {
            const normalizedSourceSongs = snapshotSongs || normalizeQueueSongs(sourceSongs)
            if (!Array.isArray(userStore.likelist)) return normalizedSourceSongs

            const likedSongIdSet = userStore.likelistSet
            const sourceSongIdSet = new Set(normalizedSourceSongs.map(song => String(song.id)))
            const songById = new Map()

            for (const song of normalizedSourceSongs) songById.set(String(song.id), song)
            if (Array.isArray(songList.value)) {
                for (const song of songList.value) songById.set(String(song.id), song)
            }

            const addedSongs = []
            for (const id of userStore.likelist) {
                const key = String(id)
                if (!sourceSongIdSet.has(key) && songById.has(key)) {
                    addedSongs.push(songById.get(key))
                }
            }
            const retainedSongs = normalizedSourceSongs.filter(song => likedSongIdSet.has(String(song.id)))
            const reconciledSongs = [...addedSongs, ...retainedSongs]
            if (reconciledSongs.length === likedSongIdSet.size) return reconciledSongs
        }

        const result = await getPlaylistAll({ id: normalizedPlaylistId })
        return normalizeQueueSongs(result?.songs || [])
    }

    async function restoreFavoritePlaylistAfterIntelligence(targetMode = 0) {
        const playlistId = intelligenceSourceSnapshot?.playlistId || userStore.favoritePlaylistId || listInfo.value?.id
        try {
            const favoriteSongs = await resolveFavoritePlaylistSongs(playlistId)
            if (favoriteSongs.length == 0) throw new Error('favorite-playlist-empty')

            const playingSongId = songId.value
            const currentFavoriteIndex = favoriteSongs.findIndex(song => String(song?.id ?? '') === String(playingSongId ?? ''))
            const returnSongId = intelligenceSourceSnapshot?.returnSongId
            const returnSongIndex = favoriteSongs.findIndex(song => String(song?.id ?? '') === String(returnSongId ?? ''))

            addToList('playlist', favoriteSongs, { id: playlistId }, { normalized: true, persist: false })

            if (currentFavoriteIndex >= 0) {
                setId(playingSongId, currentFavoriteIndex)
                scheduleNextSongAssetPrefetch()
            } else {
                const targetIndex = returnSongIndex >= 0 ? returnSongIndex : 0
                addSong(favoriteSongs[targetIndex].id, targetIndex, true)
            }

            applyPlayMode(targetMode, { inFM: false })
            savePlaylist()
            intelligenceSourceSnapshot = null
            noticeOpen('已切换回我喜欢的音乐', 2)
            return true
        } catch (error) {
            console.error('恢复我喜欢的音乐失败:', error)
            noticeOpen('暂时无法恢复我喜欢的音乐，请稍后重试', 2)
            return false
        }
    }

    function normalizeIntelligenceSongs(result) {
        const responseItems = Array.isArray(result?.data)
            ? result.data
            : (Array.isArray(result?.body?.data) ? result.body.data : [])
        const seenIds = new Set()
        const songs = []

        for (const item of responseItems) {
            const song = item?.songInfo || item?.song || item
            if (!song || !song.id) continue
            const songKey = String(song.id)
            if (seenIds.has(songKey)) continue
            seenIds.add(songKey)
            songs.push(song)
        }
        return songs
    }

    function resolveIntelligencePlaybackContext(options = {}) {
        const playlistId = options.playlistId || userStore.favoritePlaylistId || listInfo.value?.id
        const sourceSongs = Array.isArray(options.songs)
            ? normalizeQueueSongs(options.songs)
            : (Array.isArray(songList.value) ? songList.value.slice() : [])
        const likedSongIds = userStore.likelistSet
        const currentSongId = String(songId.value ?? '')
        const currentSong = sourceSongs.find(song => (
            String(song?.id ?? '') === currentSongId && likedSongIds.has(currentSongId)
        ))
        const seedSong = currentSong || sourceSongs.find(song => likedSongIds.has(String(song?.id ?? '')))

        if (!playlistId || !seedSong) return null
        return { playlistId, sourceSongs, seedSong }
    }

    async function loadIntelligenceRecommendations(context) {
        const cacheKey = `${context.playlistId}:${context.seedSong.id}`
        const cached = intelligenceRecommendationCache
        if (cached?.key === cacheKey) {
            if (cached.promise) return cached.promise
            if (cached.songs && Date.now() - cached.completedAt < INTELLIGENCE_RECOMMENDATION_CACHE_MS) {
                return cached.songs
            }
        }

        const cacheEntry = {
            key: cacheKey,
            promise: null,
            songs: null,
            completedAt: 0,
        }
        cacheEntry.promise = getIntelligenceList({
            id: context.seedSong.id,
            pid: context.playlistId,
            sid: context.seedSong.id,
            count: 1,
        }).then(result => {
            if (Number(result?.code) !== 200) {
                throw new Error(result?.message || result?.msg || 'intelligence-list-failed')
            }

            const songs = normalizeIntelligenceSongs(result)
                .filter(song => String(song.id) !== String(context.seedSong.id))
            if (songs.length == 0) throw new Error('intelligence-list-empty')

            if (intelligenceRecommendationCache === cacheEntry) {
                cacheEntry.promise = null
                cacheEntry.songs = songs
                cacheEntry.completedAt = Date.now()
            }
            return songs
        }).catch(error => {
            if (intelligenceRecommendationCache === cacheEntry) intelligenceRecommendationCache = null
            throw error
        })
        intelligenceRecommendationCache = cacheEntry
        return cacheEntry.promise
    }

    async function prefetchIntelligenceMode() {
        if (!userStore.user?.userId || !isFavoritePlaylistPlaybackContext()) return false
        const context = resolveIntelligencePlaybackContext()
        if (!context) return false

        try {
            await loadIntelligenceRecommendations(context)
            return true
        } catch (_) {
            return false
        }
    }

    async function startIntelligencePlayback(options = {}) {
        if (intelligenceModeLoading) return false
        if (!userStore.user?.userId) {
            noticeOpen('登录后才能使用心动模式', 2)
            return false
        }

        intelligenceModeLoading = true
        try {
            const context = resolveIntelligencePlaybackContext(options)
            if (!context) {
                noticeOpen('我喜欢的音乐里还没有歌曲', 2)
                return false
            }

            const recommendedSongs = await loadIntelligenceRecommendations(context)
            const queue = [context.seedSong, ...recommendedSongs]

            const sourceSnapshot = {
                playlistId: context.playlistId,
                songs: context.sourceSongs,
                returnSongId: context.seedSong.id,
            }
            const preserveCurrent = options.preserveCurrent === true
                && String(songId.value ?? '') === String(context.seedSong.id)
            const started = await playIntelligenceList(queue, { id: context.playlistId }, { preserveCurrent })
            if (!started) throw new Error('intelligence-play-failed')
            intelligenceSourceSnapshot = sourceSnapshot
            noticeOpen(`心动模式已开启 · ${queue.length} 首`, 2)
            return true
        } catch (error) {
            console.error('开启心动模式失败:', error)
            noticeOpen('心动模式暂不可用，请稍后重试', 2)
            return false
        } finally {
            intelligenceModeLoading = false
        }
    }

    return {
        isFavoritePlaylistPlaybackContext,
        prefetchIntelligenceMode,
        startIntelligencePlayback,
        restoreFavoritePlaylistAfterIntelligence,
    }
}
