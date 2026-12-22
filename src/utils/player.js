import pinia from '../store/pinia'
import { Howl, Howler, canFade } from '@/utils/player/audioRuntime.mjs'
import { songTime as formatSongTime, songTime2 as formatSongProgressTime } from './time'
import { noticeOpen } from './dialog'
import { useUserStore } from '../store/userStore'
import { usePlayerStore } from '../store/playerStore'
import { useLibraryStore } from '../store/libraryStore'
import { useOtherStore } from '../store/otherStore'
import { storeToRefs } from 'pinia'
import { computed, markRaw, toRaw, watch } from 'vue'
import { getSongDisplayName } from './songName'
import { getSirenAudioExtension, isSirenSong } from './siren'
import { syncLyricIndexForSeek } from '../composables/usePlayerRuntime'
import { getRestrictedPlaybackFailureMessage } from './restrictedPlaybackAvailability'
import { getSafeCurrentSeek, PLAYBACK_TICK_FAST_INTERVAL_MS, subscribePlaybackTick } from './player/playbackTicker'
import { initPlayerExternalBridge as initExternalBridge } from './player/externalBridge'
import { loadStoredPlaylist, persistPlaylistBeforeExit, saveStoredPlaybackProgress, saveStoredPlaylist } from './player/playlistPersistence'
import { createNextShuffledCycle, createShuffledList, findQueueIndex } from './player/queue'
import { localMusicHandle, normalizeQueueSong, normalizeQueueSongs } from './player/queueSong'
import { normalizePlaybackSnapshot, restoreQueue, restoreStoredQueue } from './player/queueRestore'
import { isTogetherSong } from './listenTogether'
import { prefetchSongAssets } from './player/assetPrefetch'
import {
    clampPlaybackProgress,
    getSongDurationSeconds,
    normalizeSongDurationSeconds,
    isRemoteNativeDurationMismatch,
    normalizePlaybackDuration,
    normalizePlaybackNumber,
    resolveActivatedPlaybackPosition,
} from './player/activationProgress.mjs'
import { createHifiOutputPlayer } from './player/hifiOutputPlayer'
import { getIndexedSong, getIndexedSongOrFirst } from './songList'
import { reportNcmPlaybackEnd, reportNcmPlaybackStart } from './ncmRecentPlayReporter'
import {
    getStreamRecoveryOptions,
    isTransientPlaybackRequestError,
    resolveSongPlaybackInfo as resolveSongPlaybackInfoBase,
} from './player/trackResolver'
import {
    checkAndLoadVideoForCurrentSong,
    pauseCurrentMusicVideo,
    reopenCurrentMusicVideo,
    isVideoClosedByUser,
    startLocalMusicVideo,
    startMusicVideo,
    stopMusicVideoSampling,
    pauseMusicVideoDOM,
    unloadMusicVideo,
    loadMusicVideo,
    musicVideoCheck,
} from './player/musicVideoSync'
import { createLyricHydrationController } from './player/lyricHydration'
import { createIntelligenceController } from './player/intelligenceMode'
import { createGaplessController } from './player/gaplessController'

export {
    localMusicHandle,
    checkAndLoadVideoForCurrentSong,
    pauseCurrentMusicVideo,
    reopenCurrentMusicVideo,
    isVideoClosedByUser,
    startLocalMusicVideo,
    startMusicVideo,
    unloadMusicVideo,
    loadMusicVideo,
    musicVideoCheck,
}
export {
    getLikeActionErrorMessage,
    isSongLiked,
    applyOptimisticLikeState,
    createLikeActionToken,
    isActiveLikeActionToken,
    queueLikeRequest,
    resolveFavoritePlaylistMeta,
    getFavoritePlaylistId,
    getFavoritePlaylistNoticeText,
    isPlaylistTrackOperationSuccess,
    updateFavoritePlaylistTrack,
    syncLikelistAfterLikeAction,
    likeSong,
} from './player/likeActions'

const otherStore = useOtherStore(pinia)
const userStore = useUserStore(pinia)
const libraryStore = useLibraryStore(pinia)
const playerStore = usePlayerStore(pinia)
const { libraryInfo } = storeToRefs(libraryStore)
const {
    currentMusic,
    playing,
    progress,
    volume,
    quality,
    playMode,
    songList,
    shuffledList,
    shuffleIndex,
    listInfo,
    songId,
    currentIndex,
    time,
    playlistWidgetShow,
    playerChangeSong,
    lyricShow,
    lyricEle,
    isLyricDelay,
    widgetState,
    localBase64Img,
    musicVideo,
    currentMusicVideo,
    musicVideoDOM,
    lyricBlur,
    showSongTranslation,
    gaplessPlayback,
    localHifiOutput,
    localHifiOutputMode,
    localHifiMpvPath,
    localHifiAudioDevice,
} = storeToRefs(playerStore)

const PLAYBACK_SNAPSHOT_PERSIST_INTERVAL_MS = 5000
const STREAM_RECOVERY_MAX_ATTEMPTS_PER_SOURCE = 2
const NORMAL_PLAY_MODES = Object.freeze([0, 1, 2, 3])
const PLAYBACK_DIRECTION_NEXT = 1
const PLAYBACK_DIRECTION_PREVIOUS = -1
const levelFieldMap = {
    standard: 'l',
    higher: 'm',
    exhigh: 'h',
    lossless: 'sq',
    hires: 'hr',
}

const fadeInDurationByHowl = new WeakMap()

let isProgress = false
let loadLast = true
let startupQueueTask = null
let waitingForAccount = false
let playModeOne = false // 为 true 代表顺序播放已全部结束
let disposeProgressTicker = null
let playerExternalBridgeInitialized = false
let playbackSnapshotPersistTimer = null
let lastPlaybackSnapshotPersistAt = 0
let lastPersistedProgressSignature = ''
let lastLocalHifiFallbackNoticeAt = 0
let playbackLoadToken = 0
let pendingPlaybackSongId = ''
let pendingPlaybackAutoplay = false
let pendingPlaybackSeek = null
let streamRecoveryKey = ''
let streamRecoveryAttempts = 0
let pendingShuffledCycle = null
let onlinePlaybackSnapshot = null
let preFmPlayMode = null
let pauseFadeToken = 0
let pauseFadePending = false
let lyricDelayTimer = null
let queueChanged = false
let clearPlaylistTimer = null

function normalizePlaybackVolume(value) {
    const parsed = Number(value)
    if (!Number.isFinite(parsed)) return 0
    if (parsed > 1 && parsed <= 100) return parsed / 100
    return Math.max(0, Math.min(1, parsed))
}

function normalizePlayerSongId(value) {
    return value === undefined || value === null || value === '' ? '' : String(value)
}

function isPersonalFMContext() {
    if (listInfo.value?.type === 'personalfm') return true
    // 私人漫游播放时队列只包含当前 FM 歌曲。刷新播放状态时即使 listInfo 短暂缺失，
    // 仍应把全局上一首/下一首交给 FM 页面处理，避免退回普通歌单逻辑。
    return Array.isArray(songList.value)
        && songList.value.length === 1
        && songList.value[0]?.type === 'fm'
}

function getCurrentSong() {
    return getIndexedSong(songList.value, currentIndex.value)
}

function getCurrentSongOrFirst() {
    return getIndexedSongOrFirst(songList.value, currentIndex.value)
}

function getCurrentHowl() {
    return currentMusic.value && typeof currentMusic.value === 'object' ? currentMusic.value : null
}

function isCurrentHowl(howl) {
    return currentMusic.value === howl || toRaw(currentMusic.value) === howl
}

function seekPlayback(playback, seconds) {
    // Howler 把与声音 ID 相同的秒数（如 1001）当作查询，显式指定 ID 才能跳转。
    const soundId = playback._sounds?.[0]?._id
    if (soundId != null) playback.seek(seconds, soundId)
    else playback.seek(seconds)
}

function resolveSongPlaybackInfo(song, options = {}) {
    return resolveSongPlaybackInfoBase(song, {
        quality: quality.value,
        ...options,
    })
}

function cancelPendingPauseFade() {
    if (!pauseFadePending) return false
    pauseFadeToken += 1
    pauseFadePending = false
    return true
}

function deferRestoreLyricDelay(delayMs) {
    if (lyricDelayTimer) {
        clearTimeout(lyricDelayTimer)
        lyricDelayTimer = null
    }
    isLyricDelay.value = false
    lyricDelayTimer = setTimeout(() => {
        lyricDelayTimer = null
        isLyricDelay.value = true
    }, delayMs)
}

// 随机队列的下标不同于原列表。只给重复 ID 额外记录行位置。
const songIndexes = computed(() => {
    const indexes = new Map()
    songList.value?.forEach((song, index) => {
        const id = normalizePlayerSongId(song?.id)
        if (!id) return
        if (!indexes.has(id)) indexes.set(id, index)
        else indexes.set(toRaw(song), index)
    })
    return indexes
})

function findSongIndexById(id) {
    return songIndexes.value.get(normalizePlayerSongId(id)) ?? -1
}

function getSongByIdOrIndex(id, index = currentIndex.value) {
    const list = Array.isArray(songList.value) ? songList.value : []
    if (id == null || id === '') return null
    if (Number.isInteger(index) && list[index] && String(list[index].id) === String(id)) return list[index]
    return list[findSongIndexById(id)] ?? null
}

function getPlaybackDurationSeconds(playbackInfo = {}, targetSongId = songId.value) {
    const playbackDuration = normalizeSongDurationSeconds(playbackInfo.duration)
    if (playbackDuration > 0) return playbackDuration

    const currentSong = getSongByIdOrIndex(targetSongId, currentIndex.value)
    return getSongDurationSeconds(currentSong)
}

function getPlaybackExpectedDurationSeconds(playback, song = getCurrentSong()) {
    const playbackDuration = normalizePlaybackDuration(playback?.__hmExpectedDuration)
    if (playbackDuration > 0) return playbackDuration
    return getSongDurationSeconds(song)
}

function getStablePlaybackDuration(playback, song, nativeDuration = normalizePlaybackDuration(playback?.duration?.())) {
    const expectedDuration = getPlaybackExpectedDurationSeconds(playback, song)

    if (playback?.__hmTrustNativeDuration) return nativeDuration || expectedDuration
    if (isRemoteNativeDurationMismatch(nativeDuration, expectedDuration)) return expectedDuration
    return nativeDuration || expectedDuration
}

function beginPendingPlayback(targetSongId, autoplay = false) {
    const normalizedTargetSongId = normalizePlayerSongId(targetSongId)
    playbackLoadToken += 1
    pendingPlaybackSongId = normalizedTargetSongId
    pendingPlaybackAutoplay = autoplay === true
    pendingPlaybackSeek = null
    return {
        token: playbackLoadToken,
        targetSongId: normalizedTargetSongId,
    }
}

// 连续切换 A → B → A 时，第一次 A 的请求也已失效。
function isCurrentPlaybackRequest(request) {
    return request.token === playbackLoadToken
        && normalizePlayerSongId(songId.value) === request.targetSongId
}

function isPendingPlaybackForCurrentSong() {
    return !!pendingPlaybackSongId
        && pendingPlaybackSongId === normalizePlayerSongId(songId.value)
}

function requestPendingPlaybackAutoplay() {
    if (!isPendingPlaybackForCurrentSong()) return false
    pendingPlaybackAutoplay = true
    return true
}

function clearPendingPlayback(request) {
    if (request && request.token !== playbackLoadToken) return
    pendingPlaybackSongId = ''
    pendingPlaybackAutoplay = false
}

function hasCurrentSongSelected() {
    return !!getCurrentSong()
}

function clearCurrentSongLevel(song) {
    if (!song) return
    song.level = null
    song.actualLevel = ''
    song.quality = ''
}

function applySirenTrackInfo(song, streamUrl) {
    if (!song) return
    const ext = getSirenAudioExtension(streamUrl)
    const sr = Howler.ctx?.sampleRate || 44100
    song.level = { sr, br: sr * 16 * 2, size: 0 }
    song.actualLevel = ext
    song.quality = ext
}

function updateCurrentSongDurationFromHowl() {
    const currentSong = getCurrentSong()
    if (!currentSong || !currentMusic.value || typeof currentMusic.value.duration !== 'function') return

    const durationMs = Math.round(getStablePlaybackDuration(currentMusic.value, currentSong) * 1000)
    if (!Number.isFinite(durationMs) || durationMs <= 0) return

    currentSong.duration = durationMs
    currentSong.dt = durationMs
}

function syncWindowsTaskbarPlaybackState() {
    try {
        const runtimePlatform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || ''
        if (!/Win/i.test(runtimePlatform)) return
        const hasCurrentSong = hasCurrentSongSelected()
        windowApi.updatePlaylistStatus({
            hasCurrentSong,
            hasPrevious: hasCurrentSong,
            hasNext: hasCurrentSong,
        })
    } catch (_) {}
}

function syncExternalPlaybackState() {
    try { windowApi.playOrPauseMusicCheck(playing.value) } catch (_) {}
    syncWindowsTaskbarPlaybackState()
}

// 统一更新窗口标题和（macOS）Dock菜单
function updateWindowTitleDock() {
    try {
        const cur = getCurrentSongOrFirst()
        if (!cur) {
            windowApi.setWindowTile('Hydrogen Music')
            return
        }
        const sName = getSongDisplayName(cur, 'Hydrogen Music', showSongTranslation.value)
        const aName = (cur.ar && cur.ar[0] && cur.ar[0].name) ? cur.ar[0].name : ''

        const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || ''
        const isMac = /Mac/i.test(platform)
        if (isMac) {
            windowApi.updateDockMenu({ name: sName, artist: aName })
        } else {
            const title = aName ? `${sName} - ${aName}` : sName
            windowApi.setWindowTile(title)
        }
    } catch (_) {}
}

function getActivePlaybackQueue() {
    const isShuffleMode = playMode.value == 3
    const activeList = isShuffleMode ? shuffledList.value : songList.value
    const list = Array.isArray(activeList) ? activeList : []
    const rawIndex = Number(isShuffleMode ? shuffleIndex.value : currentIndex.value)
    const activeIndex = Number.isInteger(rawIndex) && rawIndex >= 0 && rawIndex < list.length ? rawIndex : 0

    return {
        isShuffleMode,
        list,
        activeIndex,
    }
}

function clearPendingShuffledCycle() {
    pendingShuffledCycle = null
}

function getNextShuffledCycle() {
    const source = songIndexes.value
    if (pendingShuffledCycle?.source === source) return pendingShuffledCycle.songs

    const songs = createNextShuffledCycle(toRaw(songList.value) || [], toRaw(shuffledList.value), {
        currentSongId: songId.value,
    })
    pendingShuffledCycle = { source, songs }
    return songs
}

function commitNextShuffledCycle(nextCycle) {
    if (!Array.isArray(nextCycle)) return
    shuffledList.value = nextCycle
    shuffleIndex.value = 0
    clearPendingShuffledCycle()
}

function getPlaybackTarget(direction = PLAYBACK_DIRECTION_NEXT, options = {}) {
    if (isPersonalFMContext()) return null

    const { list, activeIndex, isShuffleMode } = getActivePlaybackQueue()
    if (list.length === 0) return null
    if (options.skipSingleCurrent && list.length === 1 && String(list[0]?.id || '') === String(songId.value || '')) return null
    if (options.stopAtSequentialEnd && !isShuffleMode && playMode.value == 0 && direction > 0 && activeIndex >= list.length - 1) return null

    if (isShuffleMode && direction > 0 && activeIndex >= list.length - 1) {
        const nextCycle = getNextShuffledCycle()
        const targetSong = nextCycle[0] || null
        if (!targetSong) return null
        return {
            song: targetSong,
            id: targetSong.id,
            index: 0,
            nextShuffledList: nextCycle,
        }
    }

    const step = direction < 0 ? -1 : 1
    let targetIndex = activeIndex + step
    if (targetIndex < 0) targetIndex = list.length - 1
    else if (targetIndex >= list.length) targetIndex = 0

    const targetSong = list[targetIndex] || null
    if (!targetSong) return null

    return {
        song: targetSong,
        id: targetSong.id,
        index: targetIndex,
    }
}

function getNextButtonPlaybackCandidate() {
    return getPlaybackTarget(PLAYBACK_DIRECTION_NEXT, {
        skipSingleCurrent: true,
    })
}

function getNextAutoPlaybackCandidate() {
    if (playMode.value == 2) return null

    return getPlaybackTarget(PLAYBACK_DIRECTION_NEXT, {
        skipSingleCurrent: true,
        stopAtSequentialEnd: true,
    })
}

function resetSongSwitchPosition() {
    cancelPendingPlaylistClear()
    loadLast = false
    playModeOne = false
    progress.value = 0
    time.value = 0
    try {
        window.dispatchEvent(new CustomEvent('mediaSession:seeked', {
            detail: { duration: 0, toTime: 0, reason: 'song-switch' }
        }))
    } catch (_) {}
}

function resetSongSwitchState() {
    resetSongSwitchPosition()
    try { localBase64Img.value = null } catch (_) {}

    if (lyricShow.value) {
        lyricShow.value = false
        playerChangeSong.value = true
    }
}

function getCurrentPlaybackElapsedSeconds(useDurationFallback = false) {
    const seek = getSafeCurrentSeek()
    if (!useDurationFallback) return seek

    const duration = normalizePlaybackDuration(time.value || currentMusic.value?.duration?.())
    if (duration > 0 && (!seek || Math.abs(duration - seek) <= 1.5)) return duration
    return seek || duration
}

function reportCurrentNcmPlaybackStart() {
    reportNcmPlaybackStart(getCurrentSong(), {
        listInfo: listInfo.value,
    })
}

function reportCurrentNcmPlaybackEnd(end = 'interrupt', useDurationFallback = false) {
    reportNcmPlaybackEnd(getCurrentSong(), {
        end,
        listInfo: listInfo.value,
        elapsedSeconds: getCurrentPlaybackElapsedSeconds(useDurationFallback),
    })
}

function buildLevelInfoFromStream(streamInfo = {}) {
    const sr = Number(streamInfo?.sr)
    const br = Number(streamInfo?.br)
    if (!Number.isFinite(sr) || sr <= 0 || !Number.isFinite(br) || br <= 0) return null
    const size = Number(streamInfo?.size)
    return {
        sr,
        br,
        size: Number.isFinite(size) && size > 0 ? size : 0,
    }
}

export function setSongLevel(level, streamInfo = null) {
    const currentSong = getCurrentSong()
    if (!currentSong) return

    const normalizedLevel = typeof level === 'string' && level ? level : 'unknown'
    const levelField = levelFieldMap[normalizedLevel]
    const mappedLevelInfo = levelField ? currentSong[levelField] : null
    const streamLevelInfo = buildLevelInfoFromStream(streamInfo || {})
    const preferStreamLevelInfo = streamInfo?.source === 'matched-source'

    currentSong.level = preferStreamLevelInfo
        ? (streamLevelInfo || mappedLevelInfo || null)
        : (mappedLevelInfo || streamLevelInfo || null)
    currentSong.actualLevel = normalizedLevel
    // 保持旧字段兼容：quality 表示当前曲目实际返回档位，而非用户偏好。
    currentSong.quality = normalizedLevel
}

function applyPlaybackInfoToCurrentSong(targetSong, playbackInfo) {
    if (!targetSong || !playbackInfo) return
    if (playbackInfo.isSiren) {
        applySirenTrackInfo(targetSong, playbackInfo.url)
        return
    }
    if (playbackInfo.trackInfo) {
        setSongLevel(playbackInfo.trackInfo.level, playbackInfo.trackInfo)
    }
}

// 模块化控制器
const lyricHydration = createLyricHydrationController({
    getCurrentSong,
    scheduleNextSongAssetPrefetch: () => scheduleNextSongAssetPrefetch(),
})
export const { syncCloudDiskSongsFromItems } = lyricHydration

const intelligenceController = createIntelligenceController({
    applyPlayMode: (...args) => applyPlayMode(...args),
    addToList: (...args) => addToList(...args),
    setId: (...args) => setId(...args),
    addSong: (...args) => addSong(...args),
    savePlaylist: () => savePlaylist(),
    scheduleNextSongAssetPrefetch: () => scheduleNextSongAssetPrefetch(),
})
export const { prefetchIntelligenceMode } = intelligenceController

const gaplessController = createGaplessController({
    getCurrentSong,
    createPlaybackHowl,
    getCurrentHowl,
    isCurrentHowl,
    isPersonalFMContext,
    getNextAutoPlaybackCandidate,
    getPlaybackDurationSeconds,
    reportCurrentNcmPlaybackEnd,
    resetSongSwitchState,
    commitNextShuffledCycle,
    setId: (...args) => setId(...args),
    savePlaylist: () => savePlaylist(),
    syncWindowsTaskbarPlaybackState,
    unloadMusicVideo,
    applyPlaybackInfoToCurrentSong,
    hydrateSongAssets: lyricHydration.hydrateSongAssets,
    stopProgressSampling: () => stopProgressSampling(),
    activatePlaybackHowl: (...args) => activatePlaybackHowl(...args),
    scheduleNextSongAssetPrefetch: () => scheduleNextSongAssetPrefetch(),
})
export const { preloadGaplessSongPlayback } = gaplessController

function scheduleNextSongAssetPrefetch() {
    const nextSong = getNextButtonPlaybackCandidate()?.song || null
    if (!nextSong) {
        if (gaplessPlayback.value) gaplessController.clearGaplessPreload()
        return
    }
    if (waitingForAccount && nextSong.type !== 'local') return
    void prefetchSongAssets(nextSong, { quality: quality.value, coverBlur: playerStore.coverBlur, immediate: true })
    if (gaplessPlayback.value) {
        void gaplessController.preloadGaplessSongPlayback(nextSong, { quality: quality.value })
    }
}

watch(showSongTranslation, () => {
    updateWindowTitleDock()
})

watch(volume, v => {
    const normalizedVolume = normalizePlaybackVolume(v)
    if (normalizedVolume !== v) {
        volume.value = normalizedVolume
        return
    }
    if (!pauseFadePending || normalizedVolume === 0) currentMusic.value?.volume?.(normalizedVolume)
    window.playerApi?.setVolume?.(normalizedVolume)
    gaplessController.syncPreloadVolume(normalizedVolume)
})

watch(
    () => [Array.isArray(songList.value) ? songList.value.length : 0, currentIndex.value, songId.value],
    () => {
        syncWindowsTaskbarPlaybackState()
    },
    { immediate: true }
)

watch(
    () => [
        listInfo.value?.type || '',
        playMode.value,
        currentIndex.value,
        shuffleIndex.value,
        songId.value,
        quality.value,
        gaplessPlayback.value,
        localHifiOutput.value,
        // 随机模式还需跟踪等长换歌和调整顺序，确保下一轮预取对应最新队列。
        playMode.value == 3 ? songIndexes.value : songList.value?.length,
        shuffledList.value?.length,
    ],
    () => {
        scheduleNextSongAssetPrefetch()
        if ((playMode.value == 2 || playMode.value == 3) && intelligenceController.isFavoritePlaylistPlaybackContext()) {
            void intelligenceController.prefetchIntelligenceMode()
        }
    },
    { immediate: true }
)

watch(gaplessPlayback, enabled => {
    if (!enabled) gaplessController.clearGaplessPreload()
})

// 列表被替换或插入、删除时才需要保存整条队列。暂停和拖动只保存精确进度。
watch(() => [songList.value?.length, shuffledList.value?.length], () => {
    cancelPendingPlaylistClear()
    queueChanged = true
}, { flush: 'sync' })

watch(
    () => (listInfo.value && listInfo.value.type) ? listInfo.value.type : null,
    (nextType, prevType) => {
        const enteringPersonalFM = nextType === 'personalfm' && prevType !== 'personalfm'
        const leavingPersonalFM = prevType === 'personalfm' && nextType !== 'personalfm'

        if (enteringPersonalFM) {
            preFmPlayMode = normalizePlayMode(playMode.value, false)
            const nextFmMode = playMode.value == 2 ? 2 : 3
            applyPlayMode(nextFmMode, { inFM: true })
            return
        }

        if (leavingPersonalFM) {
            const restoreMode = preFmPlayMode === null ? normalizePlayMode(playMode.value, false) : preFmPlayMode
            preFmPlayMode = null
            applyPlayMode(restoreMode, { inFM: false })
        }
    }
)

function shouldUseHifiOutput(playbackInfo = {}) {
    return localHifiOutput.value === true && !!playbackInfo.localPath
}

function buildHifiOutputOptions(playbackInfo = {}, targetSongId = songId.value) {
    return {
        mode: localHifiOutputMode.value || 'shared',
        mpvPath: localHifiMpvPath.value || '',
        audioDevice: localHifiAudioDevice.value || 'auto',
        volume: volume.value,
        duration: getPlaybackDurationSeconds(playbackInfo, targetSongId),
        localPath: playbackInfo.localPath || '',
        url: '',
    }
}

function notifyHifiFallback(message = 'HiFi 输出不可用，已回退普通播放') {
    const now = Date.now()
    if (now - lastLocalHifiFallbackNoticeAt < 8000) return
    lastLocalHifiFallbackNoticeAt = now
    noticeOpen(message, 2)
}

async function playPlaybackInfo(playbackInfo, autoplay, targetSongId, options = {}) {
    const resumeSeek = typeof options.resumeSeek === 'number' && !Number.isNaN(options.resumeSeek)
        ? Math.max(0, options.resumeSeek)
        : null

    if (shouldUseHifiOutput(playbackInfo)) {
        const token = playbackLoadToken
        gaplessController.clearGaplessPreload()
        // MPV 启动需要等待 IPC。期间暂停、退出或切回普通输出要沿用实际切换位置。
        if (resumeSeek !== null) progress.value = pendingPlaybackSeek ?? resumeSeek
        preparePlaybackSwitch()

        try {
            const source = playbackInfo.localPath
            const nextPlayer = markRaw(await createHifiOutputPlayer(source, buildHifiOutputOptions(playbackInfo, targetSongId)))
            if (token !== playbackLoadToken || songId.value !== targetSongId) {
                nextPlayer.unload?.()
                return true
            }

            nextPlayer.loop?.(playMode.value == 2)
            activatePlaybackHowl(nextPlayer, {
                autoplay: isPendingPlaybackForCurrentSong() ? pendingPlaybackAutoplay : autoplay,
                resumeSeek,
                instantStart: true,
                fadeInMs: 0,
            })
            return true
        } catch (error) {
            if (token !== playbackLoadToken || songId.value !== targetSongId) return false
            if (isPendingPlaybackForCurrentSong()) autoplay = pendingPlaybackAutoplay
            console.warn('HiFi 输出启动失败，回退普通播放:', error)
            notifyHifiFallback(error?.message ? `HiFi 输出不可用，已回退普通播放：${error.message}` : undefined)
        }
    }

    if (songId.value !== targetSongId) return false
    play(playbackInfo.url, autoplay, resumeSeek, {
        expectedDuration: getPlaybackDurationSeconds(playbackInfo, targetSongId),
        trustNativeDuration: !!playbackInfo.localPath,
        source: playbackInfo.source || playbackInfo.trackInfo?.source || 'netease',
    })
    return false
}

export async function playResolvedPlaybackInfo(playbackInfo, autoplay, options = {}) {
    const targetSongId = options.targetSongId ?? songId.value
    return playPlaybackInfo(playbackInfo, autoplay, targetSongId, options)
}

export async function applyCurrentHifiOutputSettings() {
    const currentSong = getCurrentSong()
    if (currentSong?.type !== 'local') return false

    const targetSongId = songId.value
    const resumeSeek = pendingPlaybackSeek ?? getSafeCurrentSeek()
    const autoplay = isPendingPlaybackForCurrentSong() ? pendingPlaybackAutoplay : playing.value
    const request = beginPendingPlayback(targetSongId, autoplay)
    try {
        const playbackInfo = await resolveSongPlaybackInfo(currentSong)
        if (!isCurrentPlaybackRequest(request) || !playbackInfo?.localPath) return false
        await playPlaybackInfo(playbackInfo, pendingPlaybackAutoplay, targetSongId, { resumeSeek })
        return isCurrentPlaybackRequest(request)
    } finally {
        clearPendingPlayback(request)
    }
}

export function prepareResolvedPlaybackSongSwitch() {
    stopProgressSampling()
    resetSongSwitchPosition()
}

function normalizePlayMode(mode, inFM = isPersonalFMContext()) {
    const parsedMode = Number(mode)
    const isValidMode = Number.isInteger(parsedMode) && NORMAL_PLAY_MODES.includes(parsedMode)
    const currentSafeMode = Number.isInteger(playMode.value) && NORMAL_PLAY_MODES.includes(playMode.value) ? playMode.value : 0
    const safeMode = isValidMode ? parsedMode : currentSafeMode
    if (inFM) return safeMode === 2 ? 2 : 3
    return safeMode
}

function syncPlayModeExternalState(mode) {
    windowApi.changeTrayMusicPlaymode(mode)
    syncWindowsTaskbarPlaybackState()

    switch (mode) {
        case 0:
        case 3:
            window.playerApi?.switchRepeatMode?.('off')
            break
        case 1:
            window.playerApi?.switchRepeatMode?.('on')
            break
        case 2:
            window.playerApi?.switchRepeatMode?.('one')
            break
    }

    window.playerApi?.switchShuffle?.(mode === 3)
}

export function applyPlayMode(mode, options = {}) {
    const inFM = Object.prototype.hasOwnProperty.call(options, 'inFM') ? options.inFM : isPersonalFMContext()
    const syncExternal = options.syncExternal !== false
    const nextMode = normalizePlayMode(mode, inFM)

    playMode.value = nextMode

    // Web Audio 和 HiFi 在音频后端循环；Howler HTML5 由 ended 事件重播。
    if (currentMusic.value?.__hmWebAudioPlayer || currentMusic.value?.__hmHifiOutputPlayer) {
        currentMusic.value.loop(nextMode == 2)
    }
    if (nextMode == 3) {
        if (Array.isArray(songList.value) && songList.value.length > 0) {
            setShuffledList()
        } else {
            shuffledList.value = []
            shuffleIndex.value = 0
        }
    } else {
        shuffledList.value = null
        shuffleIndex.value = null
    }

    if (syncExternal) syncPlayModeExternalState(nextMode)
    scheduleNextSongAssetPrefetch()
    return nextMode
}

// 启动和“下一首播放”共享同一次读盘。完整替换过队列后，旧读盘结果不再生效。
function ensureStartupQueue() {
    if (!startupQueueTask) startupQueueTask = restoreStartupQueue()
    return startupQueueTask
}

async function restoreStartupQueue() {
    if (songList.value || !loadLast) return
    const token = playbackLoadToken
    const list = await loadStoredPlaylist()
    if (!list || !loadLast || token !== playbackLoadToken || songList.value) return

    const localOnly = userStore.localOnlyMode === true
    const queue = restoreStoredQueue(list, {
        localOnly, playMode: playMode.value, currentIndex: currentIndex.value,
        shuffleIndex: shuffleIndex.value, listInfo: listInfo.value,
    })
    onlinePlaybackSnapshot = localOnly ? queue.online : null
    songList.value = queue.songList
    shuffledList.value = queue.shuffledList
    listInfo.value = queue.listInfo
    currentIndex.value = queue.currentIndex
    if (playMode.value == 3) shuffleIndex.value = queue.shuffleIndex
    songId.value = queue.song?.id ?? null
    progress.value = queue.progress
    time.value = getSongDurationSeconds(queue.song)
    queueChanged = false
    if (queue.online && (!localOnly || !list.onlinePlaybackSnapshot)) savePlaylist()
    syncWindowsTaskbarPlaybackState()
}

export async function loadLastSong(accountReady) {
    if (!loadLast) return
    const token = playbackLoadToken
    if (accountReady) {
        waitingForAccount = true
        accountReady.then(() => {
            waitingForAccount = false
            if (getNextButtonPlaybackCandidate()?.song?.type !== 'local') scheduleNextSongAssetPrefetch()
        })
    }
    await ensureStartupQueue()
    // 队列和本地播放不依赖登录，只有恢复在线曲目需要等待账号接口。
    const currentSong = getCurrentSong()
    if (!currentSong || !loadLast || token !== playbackLoadToken) return
    if (accountReady && currentSong.type !== 'local') {
        await accountReady
        if (!loadLast || token !== playbackLoadToken || currentSong !== getCurrentSong()) return
    }
    resumeCurrentSong(currentSong, false)
    if (musicVideo.value) loadMusicVideo(currentSong.id)
}

function resumeCurrentSong(song, autoplay) {
    resetStreamRecoveryAttempts()
    void getSongUrl(song.id, currentIndex.value, autoplay, song.type === 'local', null, { resumeSeek: progress.value })
}

function captureOnlinePlaybackSnapshot(sourceSongs) {
    if (!sourceSongs.some(song => song.type !== 'local')) {
        onlinePlaybackSnapshot = null
        return
    }

    onlinePlaybackSnapshot = normalizePlaybackSnapshot({
        songList: sourceSongs,
        shuffledList: shuffledList.value,
        progress: getSafeCurrentSeek(),
        time: time.value,
        songId: songId.value,
        currentIndex: currentIndex.value,
        shuffleIndex: shuffleIndex.value,
        listInfo: listInfo.value ? { ...toRaw(listInfo.value) } : null,
    })
}

function buildPersistedPlaylistPayload() {
    const payload = {
        songList: toRaw(songList.value),
        shuffledList: toRaw(shuffledList.value),
        progress: getSafeCurrentSeek(),
        songId: songId.value,
        currentIndex: currentIndex.value,
        updatedAt: Date.now(),
    }
    if (onlinePlaybackSnapshot) payload.onlinePlaybackSnapshot = onlinePlaybackSnapshot
    return payload
}

function buildPersistedProgressPayload() {
    return {
        progress: getSafeCurrentSeek(),
        songId: songId.value,
        currentIndex: currentIndex.value,
    }
}

function getProgressPersistSignature(payload) {
    if (!payload) return ''
    const progressBucket = Math.floor(normalizePlaybackNumber(payload.progress))
    return [
        normalizePlayerSongId(payload.songId),
        Number.isInteger(payload.currentIndex) ? payload.currentIndex : 0,
        progressBucket,
    ].join('|')
}

function clearPlaybackSnapshotPersistTimer() {
    if (!playbackSnapshotPersistTimer) return
    clearTimeout(playbackSnapshotPersistTimer)
    playbackSnapshotPersistTimer = null
}

function persistPlaybackProgressNow(force = false) {
    clearPlaybackSnapshotPersistTimer()
    if (!songList.value) return
    if (queueChanged) return savePlaylist()

    const payload = buildPersistedProgressPayload()
    const signature = getProgressPersistSignature(payload)
    if (!force && signature === lastPersistedProgressSignature) return

    lastPlaybackSnapshotPersistAt = Date.now()
    lastPersistedProgressSignature = signature
    saveStoredPlaybackProgress(payload)
}

function schedulePlaybackSnapshotPersist() {
    if (!songList.value || playbackSnapshotPersistTimer) return

    const elapsed = Date.now() - lastPlaybackSnapshotPersistAt
    const delay = Math.max(0, PLAYBACK_SNAPSHOT_PERSIST_INTERVAL_MS - elapsed)

    playbackSnapshotPersistTimer = setTimeout(() => {
        playbackSnapshotPersistTimer = null
        persistPlaybackProgressNow()
    }, delay)
}

function stopProgressSampling() {
    if (disposeProgressTicker) {
        disposeProgressTicker()
        disposeProgressTicker = null
    }
    gaplessController.stopGaplessTransitionMonitor()
}

function disposePlaybackImmediately(playback) {
    if (!playback) return
    try { playback.volume?.(0) } catch (_) {}
    try { playback.stop?.() } catch (_) {}
    try { playback.pause?.() } catch (_) {}
    try { playback.unload?.() } catch (_) {}
}

function clearActivePlaybackForSongSwitch() {
    gaplessController.stopPreviousPlayback()
    cancelPendingPauseFade()
    const currentHowl = getCurrentHowl()
    if (currentHowl) currentMusic.value = null
    disposePlaybackImmediately(currentHowl)
    playing.value = false
    syncExternalPlaybackState()
}

// 释放音频和歌词。只有切歌或清空队列才重置进度，同一首加载失败时仍可续播。
function releaseCurrentPlayback() {
    stopProgressSampling()
    clearActivePlaybackForSongSwitch()
    lyricHydration.resetCurrentLyricState()
}

function releasePlaybackForQueueChange() {
    reportCurrentNcmPlaybackEnd('interrupt')
    clearPendingPlayback(beginPendingPlayback(null, false))
    releaseCurrentPlayback()
    gaplessController.clearGaplessPreload()
    unloadMusicVideo()
}

function handlePlaybackLoadFailure(error, song, failedIds = new Set(), availability = null) {
    if (error) console.error('获取歌曲播放信息失败:', error)
    const isNetworkError = isTransientPlaybackRequestError(error)
    const message = isSirenSong(song) ? '当前歌曲无法播放' : getRestrictedPlaybackFailureMessage(song, availability || error)
    noticeOpen(isNetworkError ? '网络请求失败，请稍后重试' : message, 2)
    releaseCurrentPlayback()
    if (!pendingPlaybackAutoplay || isNetworkError || (playerStore.togetherRoomActive && isTogetherSong(song))) return
    if (isPersonalFMContext()) return playNext()

    // 只在这一次自动跳过过程中去重。手动选曲可以重试，随机模式也不反复洗牌。
    failedIds.add(String(song.id))
    const { list, activeIndex } = getActivePlaybackQueue()
    for (let step = 1; step < list.length; step++) {
        const index = (activeIndex + step) % list.length
        const id = list[index]?.id
        if (id != null && !failedIds.has(String(id))) {
            addSong(id, index, true, { failedIds })
            return
        }
    }
}

function registerStreamRecoveryAttempt(targetSongId, failedSource) {
    const nextKey = `${normalizePlayerSongId(targetSongId)}:${failedSource || 'netease'}`
    if (streamRecoveryKey === nextKey) {
        streamRecoveryAttempts += 1
    } else {
        streamRecoveryKey = nextKey
        streamRecoveryAttempts = 1
    }
    return streamRecoveryAttempts
}

function resetStreamRecoveryAttempts() {
    streamRecoveryKey = ''
    streamRecoveryAttempts = 0
}

async function refreshStreamAndResume() {
    const currentSong = getCurrentSong()
    const targetHowl = getCurrentHowl()
    const targetSongId = songId.value
    if (!currentSong || currentSong.type === 'local' || !targetSongId || !targetHowl) return
    if (isPendingPlaybackForCurrentSong()) return

    const recoveryOptions = getStreamRecoveryOptions(currentSong, targetHowl)
    const recoveryAttempts = registerStreamRecoveryAttempt(targetSongId, recoveryOptions.failedSource)
    if (recoveryAttempts > STREAM_RECOVERY_MAX_ATTEMPTS_PER_SOURCE) {
        noticeOpen('当前播放地址持续加载失败，请尝试切换歌曲', 2)
        releaseCurrentPlayback()
        return
    }

    // 复用当前歌曲的加载请求，换源期间仍可暂停、继续，切歌后立即释放下一首的重试机会。
    const autoplay = !pauseFadePending && (playing.value || fadeInDurationByHowl.has(targetHowl))
    const request = beginPendingPlayback(targetSongId, autoplay)
    const isActive = () => isCurrentPlaybackRequest(request) && isCurrentHowl(targetHowl)
    try {
        const playbackInfo = await resolveSongPlaybackInfo(currentSong, {
            id: targetSongId,
            quality: quality.value,
            force: true,
            preferAlternative: recoveryOptions.preferAlternative,
            alternativeOnly: recoveryOptions.alternativeOnly,
            skipRecommended: recoveryOptions.skipRecommended,
        })
        const nextStreamUrl = playbackInfo?.url || ''

        if (!isActive()) return

        if (!nextStreamUrl) {
            console.error('刷新歌曲播放地址失败：未返回url', playbackInfo?.trackInfo)
            noticeOpen(recoveryOptions.alternativeOnly ? '当前歌曲链接已失效，未找到可用替代音源' : '当前歌曲链接已失效，请尝试切换下一首', 2)
            releaseCurrentPlayback()
            return
        }

        try {
            applyPlaybackInfoToCurrentSong(currentSong, playbackInfo)
        } catch (err) {
            console.warn('更新歌曲音质信息失败:', err)
        }

        const resumeSeek = pendingPlaybackSeek ?? getSafeCurrentSeek()
        progress.value = resumeSeek
        await playPlaybackInfo(playbackInfo, pendingPlaybackAutoplay, targetSongId, { resumeSeek })
    } catch (fetchError) {
        if (!isActive()) return
        console.error('刷新歌曲播放地址失败:', fetchError)
        noticeOpen('刷新播放地址失败，请尝试切换歌曲', 2)
        releaseCurrentPlayback()
    } finally {
        clearPendingPlayback(request)
    }
}

function handleLocalPlaybackFailure(error) {
    console.warn('本地音乐加载失败:', error)
    releaseCurrentPlayback()
    noticeOpen('本地音乐无法播放，请检查文件或输出设备', 2)
}

function handleHowlPlaybackError(playback, error, message) {
    if (!isCurrentHowl(playback)) {
        gaplessController.clearPreloadIfMatches(playback)
        return
    }
    if (getCurrentSong()?.type === 'local') {
        handleLocalPlaybackFailure(error)
        return
    }
    console.warn(message, error)
    void refreshStreamAndResume()
}

function createPlaybackHowl(url) {
    let nextHowl = null
    nextHowl = markRaw(new Howl({
        src: url,
        autoplay: false,
        html5: true,
        preload: true,
        format: ['mp3', 'flac', 'aac', 'm4a', 'wav', 'ogg', 'webm', 'mp4', 'weba', 'oga'],
        // Howler 的 HTML5 循环依赖定时器，后台可能延后；统一在 ended 后重播。
        loop: false,
        volume: volume.value,
        xhr: {
            method: 'GET',
            withCredentials: true,
        },
        onplayerror: function (_id, err) {
            handleHowlPlaybackError(nextHowl, err, '检测到播放错误，尝试刷新播放地址')
        },
        onloaderror: function (_id, err) {
            handleHowlPlaybackError(nextHowl, err, '加载音频失败，尝试刷新播放地址')
        },
        onend: function () {
            if (!isCurrentHowl(nextHowl)) return
            handlePlaybackEnded()
        },
    }))

    bindPlaybackLifecycleEvents(nextHowl)

    return nextHowl
}

function preparePlaybackSwitch(nextHowl = null) {
    cancelPendingPauseFade()
    stopProgressSampling()
    const previousHowl = getCurrentHowl()
    // 只释放上一首。Howler.unload() 还会关闭并重建全局 AudioContext。
    if (previousHowl && previousHowl !== nextHowl) {
        currentMusic.value = null
        disposePlaybackImmediately(previousHowl)
    }
}

function syncActivatedHowlAfterLoad(nextHowl, normalizedSeek) {
    if (!isCurrentHowl(nextHowl)) return
    const loadedDuration = getStablePlaybackDuration(nextHowl, getCurrentSong())
    time.value = loadedDuration
    updateCurrentSongDurationFromHowl()
    const shouldRestoreStoredProgress = normalizedSeek === null && loadLast
    const activatedPosition = resolveActivatedPlaybackPosition({
        resumeSeek: normalizedSeek,
        restoreStoredProgress: shouldRestoreStoredProgress,
        storedProgress: progress.value,
        playbackProgress: nextHowl.seek?.(),
        duration: loadedDuration,
    })
    if (normalizedSeek !== null || shouldRestoreStoredProgress) loadLast = false

    if (activatedPosition.shouldSeekPlayback) {
        nextHowl.volume(0)
        seekPlayback(nextHowl, activatedPosition.progress)
    }
    progress.value = activatedPosition.progress
    playerChangeSong.value = false
    try {
        window.dispatchEvent(new CustomEvent('mediaSession:seeked', {
            detail: { duration: Math.floor(time.value || 0), toTime: progress.value || 0 }
        }))
    } catch (_) {}
}

function activatePlaybackHowl(nextHowl, { autoplay, resumeSeek = null, instantStart = false, fadeInMs = 200 } = {}) {
    const normalizedSeek = typeof resumeSeek === 'number' && !Number.isNaN(resumeSeek) ? Math.max(resumeSeek, 0) : null
    bindPlaybackLifecycleEvents(nextHowl, {
        endEvent: (nextHowl?.__hmWebAudioPlayer || nextHowl?.__hmHifiOutputPlayer) ? 'end' : '',
    })
    currentMusic.value = nextHowl
    window.playerApi?.setVolume?.(volume.value)
    checkAndLoadVideoForCurrentSong()

    if (autoplay) fadeInDurationByHowl.set(nextHowl, instantStart ? 0 : fadeInMs)
    const onLoaded = () => {
        if (!isCurrentHowl(nextHowl)) return
        // 媒体加载期间用户可能重新拖动进度，最后一次拖动优先于旧的恢复位置。
        const seek = pendingPlaybackSeek ?? normalizedSeek
        pendingPlaybackSeek = null
        syncActivatedHowlAfterLoad(nextHowl, seek)
        if (!fadeInDurationByHowl.has(nextHowl)) return
        nextHowl.volume(instantStart ? volume.value : 0)
        nextHowl.play()
    }
    if (nextHowl.state?.() === 'loaded') onLoaded()
    else nextHowl.once('load', onLoaded)
}

function bindPlaybackLifecycleEvents(playback, options = {}) {
    if (!playback || playback.__hmPlayerEventsBound) return
    playback.__hmPlayerEventsBound = true

    playback.on('play', () => handlePlaybackStarted(playback))
    playback.on('pause', () => handlePlaybackPaused(playback))
    if (options.endEvent) {
        playback.on(options.endEvent, () => {
            if (!isCurrentHowl(playback)) return
            handlePlaybackEnded()
        })
    }
    if (playback.__hmHifiOutputPlayer) {
        playback.on('duration', duration => {
            if (!isCurrentHowl(playback)) return
            const normalizedDuration = normalizePlaybackDuration(duration)
            if (normalizedDuration <= 0) return
            time.value = normalizedDuration
            updateCurrentSongDurationFromHowl()
        })
        playback.on('loaderror', (_id, error) => {
            handleHowlPlaybackError(playback, error, 'HiFi 输出播放失败，尝试刷新播放地址')
        })
    }
}

function handlePlaybackStarted(playback) {
    if (!isCurrentHowl(playback)) return
    cancelPendingPauseFade()
    resetStreamRecoveryAttempts()
    const fadeInMs = fadeInDurationByHowl.has(playback) ? fadeInDurationByHowl.get(playback) : 200
    fadeInDurationByHowl.delete(playback)
    if (playback?.__hmHifiOutputPlayer || !canFade() || fadeInMs <= 0 || volume.value === 0) {
        playback.volume(volume.value)
    } else {
        playback.fade(0, volume.value, fadeInMs)
    }
    startProgress()
    playing.value = true
    syncExternalPlaybackState()
    updateWindowTitleDock()
    reportCurrentNcmPlaybackStart()
}

function handlePlaybackPaused(playback) {
    if (!isCurrentHowl(playback)) return
    cancelPendingPauseFade()
    stopProgressSampling()
    playing.value = false
    syncExternalPlaybackState()
}

function handlePlaybackEnded() {
    // 曲尾可能先于暂停淡出结束。保留暂停位置，避免自动切歌。
    if (pauseFadePending) {
        const playback = getCurrentHowl()
        seekPlayback(playback, progress.value)
        handlePlaybackPaused(playback)
        return
    }
    reportCurrentNcmPlaybackEnd('playend', true)
    stopProgressSampling()
    if (typeof window !== 'undefined' && !window.dispatchEvent(new CustomEvent('listentogether:ended', { cancelable: true }))) return

    if (playMode.value == 2) {
        changeProgress(0)
        currentMusic.value.play()
        return
    }
    if (gaplessController.tryStartGaplessNextFromEnd()) return

    if (isPersonalFMContext()) {
        window.dispatchEvent(new CustomEvent('fmPlayModeResponse', {
            detail: { action: 'next' }
        }))
        return
    }

    if (playMode.value == 0 && currentIndex.value < songList.value.length - 1) { playNext(); return }
    if (playMode.value == 0 && currentIndex.value == songList.value.length - 1) { playing.value = false; playModeOne = true; syncExternalPlaybackState(); return }
    if (playMode.value == 1) { playNext(); return }
    if (playMode.value == 3) { playNext() }
}

function applyPlaybackDurationHints(playback, options = {}) {
    if (!playback) return
    const expectedDuration = normalizePlaybackDuration(options.expectedDuration)
    if (expectedDuration > 0) playback.__hmExpectedDuration = expectedDuration
    playback.__hmTrustNativeDuration = options.trustNativeDuration === true
    playback.__hmPlaybackSource = options.source || 'netease'
    playback.__hmPlaybackUrl = options.url || ''
}

export function play(url, autoplay, resumeSeek = null, options = {}) {
    const preloadedEntry = gaplessController.takeGaplessPreloadForCurrentSong(url)
    if (preloadedEntry?.howl) {
        applyPlaybackDurationHints(preloadedEntry.howl, {
            expectedDuration: preloadedEntry.expectedDuration || options.expectedDuration,
            trustNativeDuration: true,
            source: preloadedEntry.source || options.source,
            url,
        })
        preparePlaybackSwitch(preloadedEntry.howl)
        activatePlaybackHowl(preloadedEntry.howl, { autoplay, resumeSeek, instantStart: false })
        scheduleNextSongAssetPrefetch()
        return
    }

    // 播放地址解析期间，队列监听器可能已经开始预取下一首。
    gaplessController.clearUnusedPreloadForNextSong(getNextButtonPlaybackCandidate()?.song)
    preparePlaybackSwitch()
    const nextHowl = createPlaybackHowl(url)
    applyPlaybackDurationHints(nextHowl, { ...options, url })
    activatePlaybackHowl(nextHowl, { autoplay, resumeSeek, instantStart: false })
}

export function startProgress(options = {}) {
    stopProgressSampling()
    const currentHowl = getCurrentHowl()
    if (!currentHowl || typeof currentHowl.seek !== 'function') return

    const immediate = options.immediate !== false
    const durationLimit = normalizePlaybackDuration(time.value || getStablePlaybackDuration(currentHowl, getCurrentSong()))
    if (durationLimit > 0) time.value = durationLimit
    disposeProgressTicker = subscribePlaybackTick(snapshot => {
        const sampledDuration = normalizePlaybackDuration(snapshot.duration)
        const stableDuration = getStablePlaybackDuration(currentHowl, getCurrentSong(), snapshot.nativeDuration)
        const snapshotDuration = normalizePlaybackDuration(Math.max(sampledDuration, stableDuration))
        if (snapshotDuration > 0) time.value = snapshotDuration
        progress.value = clampPlaybackProgress(snapshot.seek, snapshotDuration)
        gaplessController.syncGaplessTransitionMonitor(snapshotDuration, snapshot.seek)
        schedulePlaybackSnapshotPersist()
    }, {
        id: 'player-progress',
        interval: PLAYBACK_TICK_FAST_INTERVAL_MS,
        immediate,
    })
    if (!immediate) gaplessController.syncGaplessTransitionMonitor(durationLimit, progress.value)
}

export function setId(id, index, fromSongList = false) {
    const fromShuffle = playMode.value == 3 && !fromSongList
    const rows = fromShuffle ? shuffledList.value : songList.value
    const target = Number.isInteger(index) ? rows?.[index] : null
    const matches = target && String(target.id) === String(id)
    // 列表可能在点击之后发生变化。行号仍匹配时保留重复曲目的具体位置。
    let rowIndex
    if (matches) rowIndex = fromShuffle ? songIndexes.value.get(toRaw(target)) : index
    const resolvedIndex = rowIndex ?? findSongIndexById(id)
    if (resolvedIndex < 0) return

    songId.value = id
    currentIndex.value = resolvedIndex
    if (playMode.value == 3) {
        shuffleIndex.value = fromShuffle && (matches || !rows?.length)
            ? index
            : Math.max(0, findQueueIndex(shuffledList.value, songList.value[resolvedIndex]))
    }
}

export function addToList(listType, songlist, listMeta = null, options = {}) {
    const songs = options.normalized === true ? songlist : normalizeQueueSongs(toRaw(songlist))
    const normalizedSongList = userStore.localOnlyMode ? songs.filter(song => song.type === 'local') : songs
    let listId = 'none'
    if (listType === 'rec') {
        listId = 'rec'
    } else if (listType === 'dj') {
        try {
            const hash = (typeof window !== 'undefined' && window.location && window.location.hash) ? window.location.hash : ''
            const parts = hash.split('?')[0].split('/')
            if (parts.length >= 4 && parts[2] === 'dj' && parts[3]) {
                listId = parts[3]
            } else if (listInfo.value?.type === 'dj' && listInfo.value.id) {
                listId = listInfo.value.id
            }
        } catch (_) {}
    } else if (listMeta && listMeta.id) {
        listId = listMeta.id
    } else if (listType === 'siren') {
        listId = normalizedSongList[0]?.al?.id || listInfo.value?.id || 'siren'
    } else if (libraryInfo.value) {
        listId = libraryInfo.value.id
    }

    listInfo.value = {
        id: listId,
        type: listType,
    }
    songList.value = normalizedSongList
    clearPendingShuffledCycle()
    syncWindowsTaskbarPlaybackState()
    if (options.persist !== false) savePlaylist()
}

export function addLocalMusicTOList(listType, localMusicList, playId, playIndex) {
    listInfo.value = {
        id: 'local',
        type: listType,
    }

    songList.value = localMusicHandle(toRaw(localMusicList), false)
    clearPendingShuffledCycle()
    syncWindowsTaskbarPlaybackState()
    playQueueSelection(playId, playIndex)
}

// 先确定选中歌曲和随机顺序，再保存一次完整队列。
export function playQueueSelection(id, index) {
    addSong(id, index, true, { fromSongList: true })
    if (playMode.value == 3) shuffleQueue(false)
    savePlaylist()
}

export function addSong(id, index, autoplay, { fromSongList = false, failedIds } = {}) {
    const requestedSong = getSongByIdOrIndex(id, index)
    if (!requestedSong || (userStore.localOnlyMode && requestedSong.type !== 'local')) return

    reportCurrentNcmPlaybackEnd('interrupt')
    resetStreamRecoveryAttempts()
    stopProgressSampling()
    resetSongSwitchState()
    setId(id, index, fromSongList)
    const playbackRequest = beginPendingPlayback(id, autoplay)
    clearActivePlaybackForSongSwitch()
    syncWindowsTaskbarPlaybackState()
    unloadMusicVideo()

    void getSongUrl(id, currentIndex.value, autoplay, getCurrentSong().type === 'local', playbackRequest, { failedIds })
}

export async function getSongUrl(id, index, autoplay, isLocal, pendingRequest = null, options = {}) {
    const targetSongId = id
    const playbackRequest = pendingRequest || beginPendingPlayback(targetSongId, autoplay)

    try {
        const targetSong = getSongByIdOrIndex(targetSongId, index)
        if (!targetSong) return

        updateWindowTitleDock()
        lyricHydration.resetCurrentLyricState()

        if (isLocal) {
            // 读取封面和歌词只依赖歌曲。切换输出设备不应取消这次读取。
            const assets = lyricHydration.hydrateSongAssets(targetSong, targetSongId, { resetLyric: false })
            try {
                const playbackInfo = await resolveSongPlaybackInfo(targetSong)
                if (!isCurrentPlaybackRequest(playbackRequest)) return
                if (!playbackInfo?.url) return handleLocalPlaybackFailure('缺少文件路径')
                await playPlaybackInfo(playbackInfo, pendingPlaybackAutoplay, targetSongId, options)
            } catch (error) {
                if (isCurrentPlaybackRequest(playbackRequest)) handleLocalPlaybackFailure(error)
                return
            }
            return assets
        }
        if (isSirenSong(targetSong)) {
            clearCurrentSongLevel(targetSong)
            try {
                const playbackInfo = await resolveSongPlaybackInfo(targetSong)
                if (!isCurrentPlaybackRequest(playbackRequest)) return

                if (!playbackInfo?.url) {
                    handlePlaybackLoadFailure(null, targetSong, options.failedIds)
                    return
                }

                const hifiStarted = await playPlaybackInfo(playbackInfo, pendingPlaybackAutoplay, targetSongId, options)
                clearPendingPlayback(playbackRequest)
                if (!isCurrentPlaybackRequest(playbackRequest)) return

                if (hifiStarted) {
                    applyPlaybackInfoToCurrentSong(targetSong, playbackInfo)
                } else {
                    const sirenHowl = getCurrentHowl()
                    if (sirenHowl) {
                        sirenHowl.once('load', () => {
                            if (!isCurrentPlaybackRequest(playbackRequest)) return
                            applyPlaybackInfoToCurrentSong(targetSong, playbackInfo)
                        })
                    }
                }

                await lyricHydration.hydrateSongAssets(targetSong, targetSongId, {
                    resetLyric: false,
                    lyricUrl: playbackInfo.lyricUrl,
                })
            } catch (error) {
                if (!isCurrentPlaybackRequest(playbackRequest)) return
                handlePlaybackLoadFailure(error, targetSong, options.failedIds)
            }
            return
        }
        try {
            const playbackInfo = await resolveSongPlaybackInfo(targetSong, {
                id,
                quality: quality.value,
                checkAvailability: true,
            })
            if (!isCurrentPlaybackRequest(playbackRequest)) return

            if (!playbackInfo?.url || playbackInfo.unavailable) {
                handlePlaybackLoadFailure(null, targetSong, options.failedIds, playbackInfo?.availability)
                return
            }

            await playPlaybackInfo(playbackInfo, pendingPlaybackAutoplay, targetSongId, options)
            clearPendingPlayback(playbackRequest)
            if (!isCurrentPlaybackRequest(playbackRequest)) return
            applyPlaybackInfoToCurrentSong(targetSong, playbackInfo)
            void lyricHydration.hydrateSongAssets(targetSong, targetSongId, { resetLyric: false })
        } catch (error) {
            if (!isCurrentPlaybackRequest(playbackRequest)) return
            handlePlaybackLoadFailure(error, targetSong, options.failedIds)
        }
    } finally {
        clearPendingPlayback(playbackRequest)
    }
}

export function startMusic() {
    cancelPendingPlaylistClear()
    if (isPendingPlaybackForCurrentSong()) {
        requestPendingPlaybackAutoplay()
        return
    }

    const currentHowl = getCurrentHowl()
    const list = Array.isArray(songList.value) ? songList.value : []

    if (!currentHowl || typeof currentHowl.play !== 'function') {
        const currentSong = getCurrentSong()
        if (!currentSong?.id) return
        if (progress.value > 0) {
            resumeCurrentSong(currentSong, true)
        } else {
            addSong(currentSong.id, currentIndex.value, true, { fromSongList: true })
        }
        return
    }

    if (currentHowl.state?.() === 'loading') {
        fadeInDurationByHowl.set(currentHowl, 200)
        return
    }

    const currentSeek = typeof currentHowl.seek === 'function' ? currentHowl.seek() : 0
    if (playMode.value == 0 && currentIndex.value == list.length - 1 && playModeOne && currentSeek == 0) {
        playNext()
        playModeOne = false
        return
    }

    const resumedFromPauseFade = cancelPendingPauseFade()
    if (resumedFromPauseFade) {
        const fromVolume = typeof currentHowl.volume === 'function' ? currentHowl.volume() : 0
        if (canFade() && typeof currentHowl.fade === 'function' && volume.value > 0 && !currentHowl.__hmHifiOutputPlayer) {
            currentHowl.fade(Number.isFinite(fromVolume) ? fromVolume : 0, volume.value, 150)
        } else {
            currentHowl.volume?.(volume.value)
        }
        startProgress()
        playing.value = true
        syncExternalPlaybackState()
    } else if (!playing.value) {
        currentHowl.play()
    }

    if (lyricShow.value) {
        deferRestoreLyricDelay(700)
    }

    if (currentMusicVideo.value && currentMusicVideo.value.id === songId.value) {
        if (getCurrentSong()?.type === 'local') {
            startLocalMusicVideo()
        } else {
            startMusicVideo()
        }
    } else if (musicVideo.value && songId.value) {
        checkAndLoadVideoForCurrentSong()
    }
}

export function pauseMusic({ immediate = false } = {}) {
    // 耳机断连时同时取消切歌取址、断流重试和已排队的 play()，不能等待淡出。
    if (immediate && pendingPlaybackAutoplay) clearPendingPlayback(beginPendingPlayback(null))
    pendingPlaybackAutoplay = false
    gaplessController.stopPreviousPlayback()
    stopProgressSampling()
    const currentHowl = getCurrentHowl()
    const loadingAutoplay = currentHowl?.state?.() === 'loading' && fadeInDurationByHowl.has(currentHowl)
    if (currentHowl) fadeInDurationByHowl.delete(currentHowl)
    if (playing.value && currentHowl) progress.value = getSafeCurrentSeek()
    if (immediate && (loadingAutoplay || currentHowl?.hasPendingPlay?.())) {
        clearActivePlaybackForSongSwitch()
    } else if (currentHowl && (immediate || (playing.value && (!canFade() || currentHowl.__hmHifiOutputPlayer || volume.value === 0)))) {
        cancelPendingPauseFade()
        if (playing.value || currentHowl.playing?.() || currentHowl.__hmWebAudioPlayer) currentHowl.pause?.()
        playing.value = false
        syncExternalPlaybackState()
    } else if (playing.value && currentHowl && typeof currentHowl.fade === 'function' && typeof currentHowl.once === 'function') {
        const token = ++pauseFadeToken
        pauseFadePending = true
        const fromVolume = typeof currentHowl.volume === 'function' ? currentHowl.volume() : volume.value
        currentHowl.fade(Number.isFinite(fromVolume) ? fromVolume : volume.value, 0, 200)
        currentHowl.once('fade', () => {
            if (token !== pauseFadeToken || !isCurrentHowl(currentHowl)) return
            pauseFadePending = false
            currentHowl.pause?.()
            playing.value = false
            syncExternalPlaybackState()
        })
    } else if (!currentHowl) {
        cancelPendingPauseFade()
        playing.value = false
        syncExternalPlaybackState()
    }
    persistPlaybackProgressNow(true)
    if (musicVideoDOM.value) {
        pauseMusicVideoDOM()
    }
    stopMusicVideoSampling()
}

export function playLast() {
    if (isPersonalFMContext()) {
        window.dispatchEvent(new CustomEvent('fmPreviousResponse', {
            detail: { action: 'previous' }
        }))
        return
    }

    const target = getPlaybackTarget(PLAYBACK_DIRECTION_PREVIOUS)
    if (!target) return
    addSong(target.id, target.index, true)
}

export function playNext() {
    if (isPersonalFMContext()) {
        window.dispatchEvent(new CustomEvent('fmNextResponse', {
            detail: { action: 'next' }
        }))
        return
    }

    const target = getPlaybackTarget(PLAYBACK_DIRECTION_NEXT)
    if (!target) return
    if (target.nextShuffledList) commitNextShuffledCycle(target.nextShuffledList)
    addSong(target.id, target.index, true)
    if (target.nextShuffledList) savePlaylist()
}

function clearLycAnimation() {
    const elements = lyricEle.value
    if (elements) {
        for (let i = 0; i < elements.length; i++) {
            const el = elements[i]
            if (!el) continue
            el.style.transitionDelay = '0s'
            if (lyricBlur.value) el.firstChild?.style?.removeProperty?.('filter')
        }
    }
    deferRestoreLyricDelay(600)
}

export function changeProgress(toTime) {
    if (!widgetState.value && lyricShow.value && lyricEle.value) clearLycAnimation()
    const currentHowl = getCurrentHowl()
    const durationLimit = normalizePlaybackDuration(getStablePlaybackDuration(currentHowl, getCurrentSong()) || time.value)
    const normalizedTime = clampPlaybackProgress(toTime, durationLimit)
    if (currentMusicVideo.value) {
        musicVideoCheck(normalizedTime, true)
    }
    if (typeof normalizedTime === 'number' && Number.isFinite(normalizedTime)) {
        progress.value = normalizedTime
        if (isPendingPlaybackForCurrentSong() || currentHowl?.state?.() === 'loading') pendingPlaybackSeek = normalizedTime
        syncLyricIndexForSeek(normalizedTime)
    }
    if (currentHowl && typeof currentHowl.seek === 'function') {
        try {
            seekPlayback(currentHowl, normalizedTime)
        } catch (error) {
            console.warn('设置播放进度失败:', error)
        }
    }
    if (disposeProgressTicker) gaplessController.syncGaplessTransitionMonitor(durationLimit, normalizedTime)
    try {
        window.dispatchEvent(new CustomEvent('mediaSession:seeked', {
            detail: { duration: Math.floor(time.value || 0), toTime: normalizedTime }
        }))
    } catch (_) {}
    persistPlaybackProgressNow(true)
}

export function changeProgressByDragStart() {
    try {
        window.dispatchEvent(new CustomEvent('playback:seek-drag-start'))
    } catch (_) {}
    stopProgressSampling()
}

export function changeProgressByDragEnd(toTime) {
    changeProgress(toTime)
    if (playing.value) startProgress({ immediate: false })
}

export async function changePlayMode() {
    if (isPersonalFMContext()) {
        applyPlayMode(playMode.value == 2 ? 3 : 2, { inFM: true })
        return
    }

    if (listInfo.value?.type === 'intelligence') {
        await intelligenceController.restoreFavoritePlaylistAfterIntelligence()
        return
    }

    if (playMode.value == 3 && intelligenceController.isFavoritePlaylistPlaybackContext()) {
        await intelligenceController.startIntelligencePlayback({ preserveCurrent: true })
        return
    }

    applyPlayMode(playMode.value != 3 ? playMode.value + 1 : 0, { inFM: false })
}

function applyExternalPlayMode(mode, options = {}) {
    if (listInfo.value?.type === 'intelligence') {
        void intelligenceController.restoreFavoritePlaylistAfterIntelligence(mode)
        return
    }
    applyPlayMode(mode, options)
}

export function playAll(listType, list, listMeta = null) {
    const songs = normalizeQueueSongs(toRaw(list)).filter(song => song.id != null)
    if (!songs.length || (userStore.localOnlyMode && !songs.some(song => song.type === 'local'))) return
    addToList(listType, songs, listMeta, { normalized: true, persist: false })
    if (playMode.value == 3) shuffleQueue(true)
    const first = playMode.value == 3 ? shuffledList.value[0] : songList.value[0]
    if (first) addSong(first.id, 0, true)
    savePlaylist()
}

function shuffleQueue(isPlayAll) {
    clearPendingShuffledCycle()
    shuffledList.value = createShuffledList(toRaw(songList.value), {
        isPlayAll,
        currentSong: toRaw(getCurrentSong()),
    })
    shuffleIndex.value = 0
}

export function setShuffledList(isPlayAll) {
    shuffleQueue(isPlayAll)
    savePlaylist()
}

export async function addToNext(nextSong, autoplay) {
    if (loadLast && !songList.value) await ensureStartupQueue()
    const normalizedNextSong = normalizeQueueSong(nextSong)
    if (!normalizedNextSong?.id || (userStore.localOnlyMode && normalizedNextSong.type !== 'local')) return
    if (isPersonalFMContext() && autoplay) {
        let isOnPersonalFMRoute = false
        try {
            const hash = (typeof window !== 'undefined' && window.location && window.location.hash) ? window.location.hash : ''
            isOnPersonalFMRoute = hash.includes('/personalfm')
        } catch (_) {}
        if (isOnPersonalFMRoute) {
            playNext()
            return
        }
        listInfo.value = null
        songList.value = []
        currentIndex.value = 0
        songId.value = null
        if (playMode.value == 3) {
            shuffledList.value = []
            shuffleIndex.value = 0
        }
    }

    if (songList.value?.length && normalizedNextSong.id == songId.value) {
        if (autoplay && (!playing.value || pauseFadePending)) startMusic()
        return
    }
    clearPendingShuffledCycle()
    if (!songList.value) songList.value = []
    const wasEmpty = songList.value.length === 0

    if (wasEmpty || !Number.isInteger(currentIndex.value) || currentIndex.value < 0) currentIndex.value = 0
    if (songList.value.length > 0 && currentIndex.value >= songList.value.length) {
        currentIndex.value = songList.value.length - 1
    }

    const si = findQueueIndex(toRaw(songList.value), toRaw(nextSong))
    const movedSong = songList.value[si]
    if (si != -1) {
        songList.value.splice(si, 1)
        if (si < currentIndex.value) currentIndex.value--
    }
    let songInsertIndex = currentIndex.value + 1
    if (songInsertIndex < 0) songInsertIndex = 0
    if (songInsertIndex > songList.value.length) songInsertIndex = songList.value.length
    songList.value.splice(songInsertIndex, 0, normalizedNextSong)

    let shuffledInsertIndex = 0
    if (playMode.value == 3) {
        if (!Array.isArray(shuffledList.value) || shuffledList.value.length === 0) {
            shuffleQueue(false)
        }
        if (!Number.isInteger(shuffleIndex.value) || shuffleIndex.value < 0) {
            const fallbackIndex = findQueueIndex(shuffledList.value, getCurrentSong())
            shuffleIndex.value = fallbackIndex >= 0 ? fallbackIndex : 0
        }
        if (shuffledList.value.length > 0 && shuffleIndex.value >= shuffledList.value.length) {
            shuffleIndex.value = shuffledList.value.length - 1
        }

        // 两个队列里同 ID 的行顺序可能不同，移动原队列选中的那一行。
        const shufflei = findQueueIndex(shuffledList.value, movedSong || normalizedNextSong)
        if (shufflei != -1) {
            shuffledList.value.splice(shufflei, 1)
            if (shufflei < shuffleIndex.value) shuffleIndex.value--
        }
        shuffledInsertIndex = shuffleIndex.value + 1
        if (shuffledInsertIndex < 0) shuffledInsertIndex = 0
        if (shuffledInsertIndex > shuffledList.value.length) shuffledInsertIndex = shuffledList.value.length
        shuffledList.value.splice(shuffledInsertIndex, 0, normalizedNextSong)
    }

    if (autoplay) addSong(normalizedNextSong.id, playMode.value == 3 ? shuffledInsertIndex : songInsertIndex, true)
    else {
        if (wasEmpty) {
            songId.value = normalizedNextSong.id
            progress.value = 0
            time.value = getSongDurationSeconds(normalizedNextSong)
        }
        noticeOpen('已添加至下一首', 2)
    }
    savePlaylist()
}

export function addToNextLocal(song, autoplay) {
    addToNext(localMusicHandle([song], true), autoplay)
}

export function enforceLocalOnlyPlayback() {
    // 队列还未读回时，直接按新模式恢复。
    if (loadLast && !songList.value) return loadLastSong()
    const sourceSongs = songList.value || []
    captureOnlinePlaybackSnapshot(sourceSongs)
    const currentSong = getCurrentSong()
    const currentSongIsLocal = currentSong?.type === 'local'
    const localSongs = sourceSongs.filter(song => song.type === 'local')
    const localShuffledSongs = (shuffledList.value || []).filter(song => song.type === 'local')

    if (!currentSongIsLocal) releasePlaybackForQueueChange()

    songList.value = localSongs.length > 0 ? localSongs : null
    listInfo.value = localSongs.length > 0 ? { id: 'local', type: 'localFiles' } : null
    clearPendingShuffledCycle()

    if (currentSongIsLocal) {
        currentIndex.value = findQueueIndex(localSongs, currentSong)
        songId.value = currentSong.id
    } else {
        currentIndex.value = 0
        songId.value = localSongs[0]?.id ?? null
        progress.value = 0
        time.value = getSongDurationSeconds(localSongs[0])
    }

    if (playMode.value == 3) {
        const selectedSong = localSongs[currentIndex.value]
        shuffledList.value = localShuffledSongs.length === localSongs.length
            ? localShuffledSongs
            : createShuffledList(localSongs, { currentSong: selectedSong })
        shuffleIndex.value = Math.max(0, findQueueIndex(shuffledList.value, selectedSong))
    } else {
        shuffledList.value = null
        shuffleIndex.value = null
    }

    syncWindowsTaskbarPlaybackState()
    savePlaylist()
    if (!currentSongIsLocal && localSongs.length && loadLast) void getSongUrl(songId.value, 0, false, true)
}

export function restoreOnlinePlayback() {
    const snapshot = onlinePlaybackSnapshot
    if (!snapshot) return false

    releasePlaybackForQueueChange()

    const queue = restoreQueue(snapshot, { playMode: playMode.value, currentIndex: currentIndex.value })
    if (queue.song !== getCurrentSong()) localBase64Img.value = null
    songList.value = queue.songList
    shuffledList.value = queue.shuffledList
    listInfo.value = snapshot.listInfo
    currentIndex.value = queue.currentIndex
    songId.value = queue.song?.id ?? null
    progress.value = queue.progress
    time.value = snapshot.time

    if (playMode.value == 3) shuffleIndex.value = queue.shuffleIndex

    onlinePlaybackSnapshot = null
    syncWindowsTaskbarPlaybackState()
    savePlaylist()

    if (queue.song) resumeCurrentSong(queue.song, false)

    return true
}

function cancelPendingPlaylistClear() {
    if (clearPlaylistTimer === null) return
    clearTimeout(clearPlaylistTimer)
    clearPlaylistTimer = null
}

function finishPlaylistClear() {
    if (clearPlaylistTimer === null) return
    cancelPendingPlaylistClear()
    releasePlaybackForQueueChange()
    resetSongSwitchPosition()
    clearPendingShuffledCycle()
    songList.value = null
    listInfo.value = null
    songId.value = null
    shuffledList.value = null
    currentIndex.value = 0
    shuffleIndex.value = 0
    localBase64Img.value = null
    widgetState.value = true
    lyricShow.value = false
    windowApi.setWindowTile('Hydrogen Music')
}

export function clearPlaylist() {
    playlistWidgetShow.value = false
    pauseMusic()
    cancelPendingPlaylistClear()
    // 保留原有的收起动画。期间换歌或修改队列会取消清空，退出时则先完成清空。
    clearPlaylistTimer = setTimeout(() => {
        finishPlaylistClear()
        savePlaylist()
    }, 300)
}

export function savePlaylist() {
    const payload = buildPersistedPlaylistPayload()
    if (saveStoredPlaylist(payload)) {
        queueChanged = false
        lastPersistedProgressSignature = getProgressPersistSignature(payload)
    }
}

export function songTime(dt) {
    return formatSongTime(dt)
}

export function songTime2(value) {
    return formatSongProgressTime(value)
}

function adjustVolume(percent) {
    const next = Math.round(volume.value * 100) + percent
    volume.value = Math.max(0, Math.min(100, next)) / 100
}

function isProgressSliderEvent(event) {
    const target = event?.target
    if (!target) return false
    if (typeof target.closest === 'function') return !!target.closest('#widget-progress')
    return target?.parentNode?.parentNode?.id == 'widget-progress'
}

export function initPlayerExternalBridge() {
    if (playerExternalBridgeInitialized) return
    playerExternalBridgeInitialized = true
    globalThis.windowApi?.onAppBackground?.(() => persistPlaybackProgressNow(true))

    initExternalBridge({
        onMouseDown(event) {
            if (isProgressSliderEvent(event)) {
                changeProgressByDragStart()
                isProgress = true
            }
        },
        onMouseUp() {
            if (!isProgress) return
            changeProgressByDragEnd(progress.value)
            isProgress = false
        },
        onWindowClick(event) {
            const target = event?.target
            if (playlistWidgetShow.value) {
                const playlistWidget = document.getElementsByClassName('playlist-widget')[0]
                const musicControl = document.getElementsByClassName('music-control')[0]
                const musicOther = document.getElementsByClassName('music-other')[0]
                const playlistWidgetPlayer = document.getElementsByClassName('playlist-widget-player')[0]
                const songControl = document.getElementsByClassName('song-control')[0]
                const contextMenu = document.getElementsByClassName('contextMune')[0]
                const isItemDelete = target?.className?.baseVal == 'item-delete'

                if (
                    playlistWidget && musicControl && musicOther && playlistWidgetPlayer && songControl && contextMenu
                    && playlistWidget.contains(target) == false
                    && musicControl.contains(target) == false
                    && musicOther.contains(target) == false
                    && playlistWidgetPlayer.contains(target) == false
                    && songControl.contains(target) == false
                    && contextMenu.contains(target) == false
                    && !isItemDelete
                ) {
                    playlistWidgetShow.value = false
                }
            }
            if (otherStore.contextMenuShow) otherStore.contextMenuShow = false

            const videoPlayer = document.getElementById('videoPlayer')
            const controls = document.getElementsByClassName('plyr__controls')[0]
            if (!otherStore.videoIsBlur && otherStore.videoPlayerShow && videoPlayer && videoPlayer.contains(target) == false) {
                otherStore.videoIsBlur = true
            } else if (otherStore.videoIsBlur && otherStore.videoPlayerShow && videoPlayer && controls && videoPlayer.contains(target) == true && controls.contains(target) != true) {
                otherStore.videoIsBlur = false
            }

            const userHead = document.getElementsByClassName('user-head')[0]
            if (userStore.appOptionShow && userHead && userHead.contains(target) != true) userStore.appOptionShow = false
        },
        onPlayOrPause() {
            if (playing.value) pauseMusic()
            else startMusic()
        },
        onLastOrNext(_event, option) {
            if (option == 'last') playLast()
            else if (option == 'next') playNext()
        },
        onPlayModeChange(_event, mode) {
            applyExternalPlayMode(mode)
        },
        onVolumeUp() {
            adjustVolume(10)
        },
        onVolumeDown() {
            adjustVolume(-10)
        },
        onProgressControl(_event, mode) {
            if (!getCurrentSong()) return
            if (mode === 'forward') changeProgress(progress.value + 3)
            else if (mode === 'back') changeProgress(progress.value - 3)
        },
        onBeforeQuit() {
            windowApi.downloadPause('shutdown')
            finishPlaylistClear()
            // 队列还没恢复时保留磁盘上的记录，不能用空列表覆盖。
            persistPlaylistBeforeExit(loadLast && !songList.value ? null : buildPersistedPlaylistPayload())
        },
        onSetPosition(positionSeconds) {
            changeProgress(positionSeconds)
        },
        onPlayerPlayPause() {
            if (playing.value) pauseMusic()
            else startMusic()
        },
        onPlayerNext() {
            playNext()
        },
        onPlayerPrevious() {
            playLast()
        },
        onPlayerPlay() {
            startMusic()
        },
        onPlayerPause() {
            pauseMusic()
        },
        onPlayerRepeat(loopStatus) {
            if (loopStatus === 'None' && playMode.value === 3) return
            if (loopStatus === 'None' || loopStatus === 'Track' || loopStatus === 'Playlist') {
                if (isPersonalFMContext()) {
                    applyPlayMode(loopStatus === 'Track' ? 2 : 3, { inFM: true })
                    return
                }
                const mode = loopStatus === 'Track' ? 2 : loopStatus === 'Playlist' ? 1 : playMode.value === 3 ? 3 : 0
                applyExternalPlayMode(mode, { inFM: false })
                return
            }
            changePlayMode()
        },
        onPlayerShuffle(shuffle) {
            if (typeof shuffle === 'boolean') {
                if (shuffle === (playMode.value === 3)) return
                if (isPersonalFMContext()) {
                    applyPlayMode(shuffle ? 3 : 2, { inFM: true })
                    return
                }
                applyExternalPlayMode(shuffle ? 3 : 0, { inFM: false })
                return
            }
            if (isPersonalFMContext()) {
                applyPlayMode(playMode.value === 2 ? 3 : 2, { inFM: true })
                return
            }
            applyExternalPlayMode(playMode.value !== 3 ? 3 : 0, { inFM: false })
        },
        onPlayerVolumeChanged(value) {
            volume.value = normalizePlaybackVolume(value)
        },
    })

    syncExternalPlaybackState()
    windowApi.changeTrayMusicPlaymode(playMode.value)
}
