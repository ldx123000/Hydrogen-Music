import { markRaw } from 'vue'
import { storeToRefs } from 'pinia'
import pinia from '../../store/pinia'
import { usePlayerStore } from '../../store/playerStore'
import { getPreferredQuality } from '../quality'
import { isSirenSong } from '../siren'
import { clampPlaybackProgress, normalizePlaybackDuration } from './activationProgress.mjs'
import { getSongAssetKey } from './assetPrefetch'
import { runIdleTask } from './idleTask'
import { subscribePlaybackTick } from './playbackTicker'
import {
    hasAnyPlaybackAlternative,
    isMatchedSourcePlaybackInfo,
    resolveSongPlaybackInfo,
} from './trackResolver'
import { canFade, preloadAudio } from '@/utils/player/audioRuntime.mjs'

const playerStore = usePlayerStore(pinia)
const {
    volume,
    quality,
    playMode,
    songList,
    listInfo,
    songId,
    currentIndex,
    gaplessPlayback,
    localHifiOutput,
} = storeToRefs(playerStore)

const GAPLESS_PRELOAD_MAX_AGE_MS = 15 * 60 * 1000
const GAPLESS_PRELOAD_IDLE_TIMEOUT_MS = 1500
const GAPLESS_EARLY_START_SECONDS = 0.85
const GAPLESS_CROSSFADE_MS = 700
const GAPLESS_MONITOR_WINDOW_SECONDS = GAPLESS_EARLY_START_SECONDS + 1

export function createGaplessController({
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
    setId,
    savePlaylist,
    syncWindowsTaskbarPlaybackState,
    unloadMusicVideo,
    applyPlaybackInfoToCurrentSong,
    hydrateSongAssets,
    stopProgressSampling,
    activatePlaybackHowl,
    scheduleNextSongAssetPrefetch,
}) {
    let gaplessPreload = null
    let pendingGaplessPreload = null
    let disposeGaplessTransitionTicker = null
    let gaplessTransitionInProgress = false
    let finishFadeOut = null

    function clearGaplessPreload(invalidatePending = true) {
        const entry = gaplessPreload
        if (invalidatePending) pendingGaplessPreload = null
        if (!entry) return

        try { entry.howl?.unload?.() } catch (_) {}
        gaplessPreload = null
    }

    function stopGaplessTransitionMonitor() {
        disposeGaplessTransitionTicker?.()
        disposeGaplessTransitionTicker = null
    }

    function isGaplessPreloadUsable(entry, song, url = '') {
        if (!entry || !song) return false
        if (Date.now() - entry.createdAt > GAPLESS_PRELOAD_MAX_AGE_MS) return false
        if (entry.key !== getSongAssetKey(song)) return false
        if (entry.quality && entry.quality !== getPreferredQuality(quality.value)) return false
        if (url && entry.url && entry.url !== url) return false
        return !!(entry.howl && typeof entry.howl.play === 'function' && entry.howl.state?.() !== 'unloaded')
    }

    function stopPreviousPlayback() {
        finishFadeOut?.()
    }

    function syncPreloadVolume(normalizedVolume) {
        if (normalizedVolume === 0) stopPreviousPlayback()
        if (gaplessPreload?.howl && !isCurrentHowl(gaplessPreload.howl)) {
            gaplessPreload.howl.volume?.(normalizedVolume)
        }
    }

    function clearPreloadIfMatches(playback) {
        if (gaplessPreload?.howl === playback) clearGaplessPreload(false)
    }

    function clearUnusedPreloadForNextSong(nextSong) {
        if (gaplessPreload && !isGaplessPreloadUsable(gaplessPreload, nextSong)) {
            clearGaplessPreload(false)
        }
    }

    function preloadGaplessSongPlayback(song, options = {}) {
        if (!gaplessPlayback.value || playMode.value == 2) {
            clearGaplessPreload()
            return Promise.resolve(null)
        }
        if (!song || typeof song !== 'object') {
            clearGaplessPreload()
            return Promise.resolve(null)
        }
        if (localHifiOutput.value === true && song?.type === 'local') {
            clearGaplessPreload()
            return Promise.resolve(null)
        }

        const key = getSongAssetKey(song)
        if (!key || key === getSongAssetKey(getCurrentSong())) {
            clearGaplessPreload()
            return Promise.resolve(null)
        }

        const preferredQuality = song?.type === 'local' || isSirenSong(song) ? '' : getPreferredQuality(options.quality ?? quality.value)
        if (pendingGaplessPreload?.key === key && pendingGaplessPreload.quality === preferredQuality) {
            return pendingGaplessPreload.promise
        }
        if (gaplessPreload?.quality === preferredQuality && isGaplessPreloadUsable(gaplessPreload, song)) {
            pendingGaplessPreload = null
            return Promise.resolve(gaplessPreload)
        }

        if (isPersonalFMContext() && gaplessPreload?.key && gaplessPreload.key !== key) {
            clearGaplessPreload()
        }

        const task = { key, quality: preferredQuality }
        pendingGaplessPreload = task
        const isCurrent = () => pendingGaplessPreload === task && gaplessPlayback.value
        task.promise = runIdleTask(async () => {
            try {
                if (!isCurrent()) return null

                const shouldPreloadAlternative = song?.type !== 'local' && !isSirenSong(song) && hasAnyPlaybackAlternative(song)
                const playbackInfo = await resolveSongPlaybackInfo(song, {
                    quality: preferredQuality,
                    checkAvailability: shouldPreloadAlternative,
                })
                if (!isCurrent() || !playbackInfo?.url) return null
                if (isMatchedSourcePlaybackInfo(playbackInfo)) {
                    clearGaplessPreload(false)
                    return null
                }

                const nextHowl = await preloadAudio(playbackInfo.url, {
                    createPlaybackHowl,
                    localPath: playbackInfo.localPath,
                    isCurrent,
                })
                if (!nextHowl) return null
                if (!isCurrent()) {
                    nextHowl.unload()
                    return null
                }
                nextHowl.__hmExpectedDuration = getPlaybackDurationSeconds(playbackInfo, song.id)
                nextHowl.__hmTrustNativeDuration = !!(nextHowl.__hmWebAudioPlayer || playbackInfo.localPath)
                nextHowl.__hmPlaybackSource = playbackInfo.source || playbackInfo.trackInfo?.source || 'netease'
                const entry = {
                    key,
                    song,
                    songId: song.id,
                    url: playbackInfo.url,
                    quality: preferredQuality,
                    trackInfo: playbackInfo.trackInfo,
                    expectedDuration: nextHowl.__hmExpectedDuration,
                    source: nextHowl.__hmPlaybackSource,
                    howl: markRaw(nextHowl),
                    createdAt: Date.now(),
                }

                clearGaplessPreload(false)
                gaplessPreload = entry
                return entry
            } catch (error) {
                console.warn('预缓冲下一首音频失败:', error)
                return null
            }
        }, {
            timeout: GAPLESS_PRELOAD_IDLE_TIMEOUT_MS,
            fallbackDelay: 250,
        }).finally(() => {
            if (pendingGaplessPreload === task) pendingGaplessPreload = null
        })
        return task.promise
    }

    function takeGaplessPreloadForCurrentSong(url) {
        if (!gaplessPlayback.value) return null
        const currentSong = getCurrentSong()
        if (!isGaplessPreloadUsable(gaplessPreload, currentSong, url)) return null

        const entry = gaplessPreload
        gaplessPreload = null
        return entry
    }

    function fadeOutPreviousHowlForGapless(previousHowl, nextHowl) {
        if (!previousHowl || previousHowl === nextHowl) return

        stopPreviousPlayback()
        if (!canFade()) {
            previousHowl.unload?.()
            return
        }
        // 淡出完成、超时、暂停和静音都可能触发清理，只释放一次。
        const finish = () => {
            if (finishFadeOut !== finish) return
            finishFadeOut = null
            clearTimeout(timer)
            try { previousHowl.unload?.() } catch (_) {}
        }
        finishFadeOut = finish
        const timer = setTimeout(finish, GAPLESS_CROSSFADE_MS + 80)
        try {
            const fromVolume = typeof previousHowl.volume === 'function' ? previousHowl.volume() : volume.value
            previousHowl.fade(fromVolume, 0, GAPLESS_CROSSFADE_MS)
            previousHowl.once?.('fade', finish)
        } catch (_) {
            finish()
        }
    }

    function applyGaplessTargetState(target) {
        if (target.isPersonalFm) {
            songId.value = target.id
            currentIndex.value = 0
            songList.value = [{ ...target.song, type: 'fm' }]
            listInfo.value = {
                id: 'personalfm',
                type: 'personalfm',
                name: '私人漫游',
            }
            return
        }

        if (target.nextShuffledList) commitNextShuffledCycle(target.nextShuffledList)
        setId(target.id, target.index)
        if (target.nextShuffledList) savePlaylist()
    }

    function dispatchGaplessTargetStarted(target) {
        if (!target.isPersonalFm) {
            scheduleNextSongAssetPrefetch()
            return
        }

        try {
            window.dispatchEvent(new CustomEvent('fmGaplessStarted', {
                detail: { action: 'next', songId: target.id }
            }))
        } catch (_) {}
    }

    function startGaplessTarget(target, entry, options = {}) {
        if (!target?.song || target.id == null || !entry?.howl) return false

        const previousHowl = getCurrentHowl()
        reportCurrentNcmPlaybackEnd('playend', true)
        gaplessPreload = null
        resetSongSwitchState()
        applyGaplessTargetState(target)
        syncWindowsTaskbarPlaybackState()
        unloadMusicVideo()
        applyPlaybackInfoToCurrentSong(target.song, {
            url: entry.url,
            trackInfo: entry.trackInfo,
            isSiren: isSirenSong(target.song),
        })
        void hydrateSongAssets(target.song, target.id, {
            resetLyric: true,
            emptyFallback: true,
        })
        stopProgressSampling()
        activatePlaybackHowl(entry.howl, {
            autoplay: true,
            instantStart: options.early !== true,
            fadeInMs: GAPLESS_CROSSFADE_MS,
        })
        fadeOutPreviousHowlForGapless(previousHowl, entry.howl)
        dispatchGaplessTargetStarted(target)
        return true
    }

    function getGaplessStartTarget(entry) {
        if (isPersonalFMContext()) {
            if (!entry?.song) return null
            return {
                song: entry.song,
                id: entry.song.id,
                isPersonalFm: true,
            }
        }

        const candidate = getNextAutoPlaybackCandidate()
        if (!candidate) return null
        return {
            song: candidate.song,
            id: candidate.id,
            index: candidate.index,
            nextShuffledList: candidate.nextShuffledList,
            isPersonalFm: false,
        }
    }

    function tryStartGaplessNextFromEnd(options = {}) {
        if (playerStore.togetherRoomActive) return false
        if (!gaplessPlayback.value) return false

        const entry = gaplessPreload
        const target = getGaplessStartTarget(entry)
        if (!target || !isGaplessPreloadUsable(entry, target.song)) return false
        // 流式预载仍在等待首帧时，保留当前曲直到自然结束。
        if (options.early && (!canFade() || entry.howl.state() !== 'loaded')) return false

        return startGaplessTarget(target, entry, options)
    }

    function maybeStartGaplessNextBeforeEnd(snapshot) {
        if (gaplessTransitionInProgress) return
        if (!gaplessPlayback.value || playMode.value == 2) return
        if (!snapshot?.playing) return

        const duration = normalizePlaybackDuration(snapshot.duration)
        const seek = clampPlaybackProgress(snapshot.seek, duration)
        if (duration <= 0 || seek <= 0) return

        const remaining = duration - seek
        if (remaining <= 0 || remaining > GAPLESS_EARLY_START_SECONDS) return

        gaplessTransitionInProgress = true
        const started = tryStartGaplessNextFromEnd({ early: true })
        if (!started) {
            gaplessTransitionInProgress = false
        } else if (typeof window !== 'undefined') {
            window.setTimeout(() => {
                gaplessTransitionInProgress = false
            }, GAPLESS_CROSSFADE_MS + 120)
        } else {
            gaplessTransitionInProgress = false
        }
    }

    // 平时共用进度采样，只在接近交叉淡化点时切换到 25 ms 精度。
    function syncGaplessTransitionMonitor(duration, seek) {
        const remaining = duration - seek
        if (!gaplessPlayback.value || playMode.value == 2 || remaining <= 0 || remaining > GAPLESS_MONITOR_WINDOW_SECONDS) {
            stopGaplessTransitionMonitor()
            return
        }
        if (disposeGaplessTransitionTicker) return
        disposeGaplessTransitionTicker = subscribePlaybackTick(maybeStartGaplessNextBeforeEnd, {
            id: 'player-gapless-transition',
            interval: 25,
            immediate: false,
        })
    }

    return {
        clearGaplessPreload,
        stopGaplessTransitionMonitor,
        isGaplessPreloadUsable,
        syncPreloadVolume,
        stopPreviousPlayback,
        clearPreloadIfMatches,
        clearUnusedPreloadForNextSong,
        preloadGaplessSongPlayback,
        takeGaplessPreloadForCurrentSong,
        tryStartGaplessNextFromEnd,
        syncGaplessTransitionMonitor,
    }
}
