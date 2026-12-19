import { storeToRefs } from 'pinia'
import pinia from '../../store/pinia'
import { usePlayerStore } from '../../store/playerStore'
import { verifyStoredMusicVideo } from '../musicVideoLookup'
import { isSeekInMusicVideoTiming, isValidMusicVideoTiming } from '../musicVideoTiming'
import { getIndexedSong } from '../songList'
import { normalizePlaybackNumber } from './activationProgress.mjs'
import { PLAYBACK_TICK_FAST_INTERVAL_MS, subscribePlaybackTick } from './playbackTicker'

const playerStore = usePlayerStore(pinia)
const {
    playing,
    songList,
    listInfo,
    songId,
    currentIndex,
    musicVideo,
    currentMusicVideo,
    musicVideoDOM,
    videoIsPlaying,
    playerShow,
} = storeToRefs(playerStore)

const MUSIC_VIDEO_SYNC_TOLERANCE_SECONDS = 0.5
const closedVideoMemory = new Set()

let disposeVideoTicker = null
let currentTiming = null
let musicVideoLoadToken = 0

function isPersonalFMContext() {
    return listInfo.value?.type === 'personalfm'
}

function getCurrentSong() {
    return getIndexedSong(songList.value, currentIndex.value)
}

export function stopMusicVideoSampling() {
    if (!disposeVideoTicker) return
    disposeVideoTicker()
    disposeVideoTicker = null
}

function startMusicVideoSampling() {
    stopMusicVideoSampling()
    disposeVideoTicker = subscribePlaybackTick(snapshot => {
        musicVideoCheck(snapshot.seek)
    }, {
        id: 'player-mv-sync',
        interval: PLAYBACK_TICK_FAST_INTERVAL_MS,
        immediate: true,
    })
}

export function startLocalMusicVideo() {
    startMusicVideoSampling()
}

export function startMusicVideo() {
    startMusicVideoSampling()
}

function prepareMusicVideoDOMForPlayback() {
    if (!musicVideoDOM.value) return
    try {
        musicVideoDOM.value.muted = true
        musicVideoDOM.value.volume = 0
        if (musicVideoDOM.value.media) {
            musicVideoDOM.value.media.muted = true
            musicVideoDOM.value.media.defaultMuted = true
            musicVideoDOM.value.media.volume = 0
            musicVideoDOM.value.media.setAttribute?.('muted', '')
        }
    } catch (error) {
        console.warn('准备音乐视频播放时出错:', error)
    }
}

export function pauseMusicVideoDOM() {
    if (!musicVideoDOM.value) return
    try {
        musicVideoDOM.value.pause()
    } catch (error) {
        console.warn('暂停音乐视频时出错:', error)
    }
}

function stopVisibleMusicVideo() {
    videoIsPlaying.value = false
    playerShow.value = true
    currentTiming = null
    if (!musicVideoDOM.value?.paused) pauseMusicVideoDOM()
}

export function unloadMusicVideo() {
    musicVideoLoadToken += 1
    currentMusicVideo.value = null
    videoIsPlaying.value = false
    playerShow.value = true
    currentTiming = null
    stopMusicVideoSampling()
    pauseMusicVideoDOM()
    musicVideoDOM.value = null
}

function isValidMusicVideoResult(result, targetSongId) {
    return !!(
        result &&
        result !== '404' &&
        result.data?.path &&
        String(result.data.id) === String(targetSongId)
    )
}

async function loadMusicVideoForSong(targetSongId, options = {}) {
    unloadMusicVideo()
    const loadToken = musicVideoLoadToken

    if (!targetSongId) return
    if (options.respectEnabled && !musicVideo.value) return
    if (options.respectClosedMemory && closedVideoMemory.has(targetSongId)) return

    try {
        const result = await verifyStoredMusicVideo(targetSongId)
        if (loadToken !== musicVideoLoadToken || songId.value !== targetSongId) return
        if (options.respectEnabled && !musicVideo.value) return
        if (options.respectClosedMemory && closedVideoMemory.has(targetSongId)) return
        if (!isValidMusicVideoResult(result, targetSongId)) return

        currentMusicVideo.value = { ...result.data, id: targetSongId }
        startMusicVideoSampling()
    } catch (error) {
        console.error('检查视频文件时出错:', error)
    }
}

export function loadMusicVideo(id) {
    if (String(id) !== String(songId.value)) return
    return loadMusicVideoForSong(songId.value)
}

export function checkAndLoadVideoForCurrentSong() {
    return loadMusicVideoForSong(songId.value, {
        respectEnabled: true,
        respectClosedMemory: true,
    })
}

export function pauseCurrentMusicVideo() {
    if (!musicVideo.value) return false
    if (!currentMusicVideo.value || !currentMusicVideo.value.id) return false
    if (currentMusicVideo.value.id !== songId.value) return false

    closedVideoMemory.add(songId.value)
    unloadMusicVideo()
    return true
}

export function reopenCurrentMusicVideo() {
    if (!musicVideo.value || !songId.value) return false
    if (currentMusicVideo.value && currentMusicVideo.value.id === songId.value) return true

    closedVideoMemory.delete(songId.value)
    checkAndLoadVideoForCurrentSong()
    return true
}

export function isVideoClosedByUser(targetSongId) {
    return closedVideoMemory.has(targetSongId)
}

function syncMusicVideoTiming(timing, seek, update) {
    const player = musicVideoDOM.value
    // Plyr 在元数据未加载时会忽略 currentTime，等待就绪事件再同步。
    if (!player?.media || player.media.readyState < 1 || !player.duration) return

    const videoTime = timing.videoTiming + seek - timing.start
    const enteringTiming = currentTiming !== timing || !videoIsPlaying.value
    const drifted = Math.abs(player.currentTime - videoTime) > MUSIC_VIDEO_SYNC_TOLERANCE_SECONDS
    if (update || enteringTiming || (drifted && !player.media.seeking)) {
        player.currentTime = videoTime
    }
    currentTiming = timing
    videoIsPlaying.value = true
    if (!update && enteringTiming) playerShow.value = false

    if (playing.value && player.paused && !player.media.error) {
        prepareMusicVideoDOMForPlayback()
        player.play()?.catch(error => {
            if (error.name !== 'AbortError') console.error('播放音乐视频失败:', error)
        })
    } else if (!playing.value && !player.paused) {
        pauseMusicVideoDOM()
    }
}

export function musicVideoCheck(seek, update) {
    if (!musicVideo.value) return
    if (!currentMusicVideo.value) return
    if (!Array.isArray(currentMusicVideo.value.timing) || currentMusicVideo.value.timing.length === 0) return
    if (!musicVideoDOM.value) return

    const isPersonalFM = isPersonalFMContext()

    if (!songId.value || !currentMusicVideo.value.id) {
        unloadMusicVideo()
        return
    }

    if (songId.value !== currentMusicVideo.value.id) {
        unloadMusicVideo()
        return
    }

    const currentSong = getCurrentSong()
    if (!isPersonalFM && currentSong && String(currentSong.id) !== String(currentMusicVideo.value.id)) {
        unloadMusicVideo()
        return
    }

    const normalizedSeek = normalizePlaybackNumber(seek)

    if (currentTiming && isSeekInMusicVideoTiming(normalizedSeek, currentTiming)) {
        syncMusicVideoTiming(currentTiming, normalizedSeek, update)
        return
    }

    for (const timing of currentMusicVideo.value.timing) {
        if (!isValidMusicVideoTiming(timing)) {
            console.warn('无效的时间段数据:', timing)
            continue
        }

        if (!isSeekInMusicVideoTiming(normalizedSeek, timing)) continue
        syncMusicVideoTiming(timing, normalizedSeek, update)
        return
    }

    stopVisibleMusicVideo()
}
