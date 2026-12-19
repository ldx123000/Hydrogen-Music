import pinia from '../store/pinia'
import { watch } from 'vue'
import { storeToRefs } from 'pinia'
import { usePlayerStore } from '../store/playerStore'
import { startMusic, pauseMusic, playNext, playLast, changeProgress } from './player/lazy'
import { getSongDisplayName } from './songName'
import { getIndexedSong, getIndexedSongOrFirst } from './songList'
import { getSongCoverUrl, withCoverParam } from './coverBackdrop'

function getCurrentTrack(storeRefs) {
  const { songList, currentIndex, playMode, shuffledList, shuffleIndex, songId } = storeRefs
  const isShuffleMode = Number(playMode.value) === 3
  const activeList = isShuffleMode && Array.isArray(shuffledList.value) && shuffledList.value.length > 0
    ? shuffledList.value
    : songList.value
  const activeIndex = isShuffleMode ? shuffleIndex.value : currentIndex.value
  const indexedTrack = getIndexedSong(activeList, activeIndex)
  if (indexedTrack) return indexedTrack

  const targetId = songId.value === undefined || songId.value === null ? '' : String(songId.value)
  if (targetId && Array.isArray(activeList)) {
    const matchedTrack = activeList.find(track => track && String(track.id) === targetId)
    if (matchedTrack) return matchedTrack
  }

  return getIndexedSongOrFirst(songList.value, currentIndex.value)
}

function getArtworkForTrack(track, localBase64) {
  const arts = []
  if (track.type === 'local' && localBase64) {
    arts.push({ src: localBase64 })
  }
  const cover = getSongCoverUrl(track) || null
  if (cover) {
    // Use a single stable size to avoid artwork swaps in OS UI
    arts.push({ src: withCoverParam(cover, 256) })
  }
  return arts
}

function getArtistsForTrack(track) {
  if (Array.isArray(track?.ar)) {
    const artists = track.ar.map(a => a && a.name).filter(Boolean)
    if (artists.length > 0) return artists
  }
  if (Array.isArray(track?.artists)) {
    const artists = track.artists.map(a => typeof a === 'string' ? a : a?.name).filter(Boolean)
    if (artists.length > 0) return artists
  }
  if (track?.artist) return String(track.artist).split(/\s*[,/、]\s*/).filter(Boolean)
  return []
}

function getMediaSessionApi() {
  if (typeof navigator === 'undefined') return null
  if (!navigator.mediaSession) return null
  return navigator.mediaSession
}

let mediaSessionInitialized = false

export function initMediaSession() {
  if (mediaSessionInitialized) return
  if (typeof navigator === 'undefined') return
  mediaSessionInitialized = true

  const platform = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || ''
  const isMac = /Mac/i.test(platform)
  const mediaSession = getMediaSessionApi()

  const playerStore = usePlayerStore(pinia)
  const refs = storeToRefs(playerStore)
  const { playing, progress, time, localBase64Img, showSongTranslation, songId } = refs

  // 平台与节流参数（封面仅换曲更新；进度略动态且限流）
  const POS_MIN_INTERVAL = 1000 // macOS 更保守，Windows/其他约 1s
  const POS_MIN_DELTA = 0.8 // 小于 ~0.8s 的微小变化不推送
  // 切歌后短时间内更积极同步（爆发窗口）
  const BURST_WINDOW_MS = 2000
  const POS_MIN_INTERVAL_BURST = 450
  const POS_MIN_DELTA_BURST = 0.2
  let lastPos = -1
  let lastTs = 0
  let lastMetadataDuration = 0
  let lastMetadataSignature = ''
  let burstUntil = 0
  const inBurst = () => Date.now() < burstUntil

  const updatePlaybackState = () => {
    try {
      if (!mediaSession) return
      mediaSession.playbackState = getCurrentTrack(refs) ? (playing.value ? 'playing' : 'paused') : 'none'
    } catch (_) {}
  }

  const clearMetadata = () => {
    try {
      if (mediaSession) {
        mediaSession.metadata = null
        mediaSession.playbackState = 'none'
      }
    } catch (_) {}
    try { window.playerApi?.sendMetaData?.(null) } catch (_) {}
    updatePosition({ forceZero: true })
    lastMetadataDuration = 0
    lastMetadataSignature = ''
  }

  // 静态模式：允许在“重置”时将进度归零，即便时长未知
  const updatePosition = (opts = {}) => {
    const { forceZero = false, override } = opts || {}
    try {
      let duration = Number(time.value) || 0
      let position = Number(progress.value) || 0
      if (override && typeof override.duration === 'number') duration = override.duration
      if (override && typeof override.position === 'number') position = override.position
      if (forceZero) {
        duration = Number(override && typeof override.duration === 'number' ? override.duration : 0)
        position = 0
      }
      window.playerApi?.sendPlayerCurrentTrackTime?.(position)
      lastPos = position
      lastTs = Date.now()
      if (!mediaSession || typeof mediaSession.setPositionState !== 'function') return
      if (duration <= 0) {
        // 清空或切换曲目时移除上一首的系统进度条。
        if (forceZero || override?.duration === 0) mediaSession.setPositionState()
        return
      }
      const safePosition = Math.max(0, Math.min(position, duration))
      mediaSession.setPositionState({ duration, position: safePosition, playbackRate: 1.0 })
    } catch (_) {}
  }

  const updatePositionThrottled = (opts = {}) => {
    const { force = false } = opts || {}
    try {
      // macOS: 仅在爆发窗口或显式强制时做周期更新，避免封面闪烁
      if (isMac && !force && !inBurst()) return
      const dur = Number(time.value) || 0
      const pos = Number(progress.value) || 0
      const now = Date.now()
      const minInterval = inBurst() ? POS_MIN_INTERVAL_BURST : POS_MIN_INTERVAL
      const minDelta = inBurst() ? POS_MIN_DELTA_BURST : POS_MIN_DELTA
      const tooSoon = (now - lastTs) < minInterval
      const smallMove = Math.abs(pos - lastPos) < minDelta
      if (!force && (tooSoon || smallMove)) return
      updatePosition({ override: { duration: dur, position: pos } })
    } catch (_) {}
  }

  const updateMetadata = (opts = {}) => {
    const { trackChanged = false } = opts
    const cur = getCurrentTrack(refs)
    if (!cur) {
      clearMetadata()
      return
    }
    const title = getSongDisplayName(cur, 'Hydrogen Music', showSongTranslation.value)
    const artists = getArtistsForTrack(cur)
    const artist = artists.join(', ')
    const album = cur.al?.name || cur.album?.name || (typeof cur.album === 'string' ? cur.album : '')
    const duration = Number(time.value) || 0
    let artwork = getArtworkForTrack(cur, localBase64Img.value)
    if (isMac && artwork.length > 1) artwork = [artwork[0]]
    const trackId = cur && (cur.id || cur.url || 'local')
    const metadataSignature = [
      String(trackId ?? ''),
      title,
      artist,
      album,
      artwork[0]?.src || '',
      Math.round(duration * 4),
    ].join('\u0000')
    if (!trackChanged && metadataSignature === lastMetadataSignature) {
      updatePlaybackState()
      return
    }
    try {
      const metadata = {
        title: title,
        artist: artist,
        artists: artists,
        album: album,
        artwork: artwork,
        length: duration,
        // 供 mpris 使用的附加字段
        trackId,
        url: (typeof cur.url === 'string') ? cur.url : ''
      }

      if (mediaSession && typeof window.MediaMetadata === 'function') {
        mediaSession.metadata = new window.MediaMetadata({ title, artist, album, artwork: metadata.artwork })
      }
      // 发送给 mpris（Linux）桥接
      try { window.playerApi?.sendMetaData?.(metadata) } catch (_) {}
    } catch (_) {}
    lastMetadataDuration = duration
    lastMetadataSignature = metadataSignature
    updatePlaybackState()
    // 正常切歌时播放器已归零，恢复队列时则保留保存的进度。
    if (trackChanged) burstUntil = Date.now() + BURST_WINDOW_MS
    updatePositionThrottled({ force: true })
  }

  const updateMetadataDuration = () => {
    const duration = Number(time.value) || 0
    if (duration <= 0) return
    if (Math.abs(duration - lastMetadataDuration) < 0.25) return
    updateMetadata()
  }

  // Initial registration of action handlers (SMTC hooks)
  try {
    if (mediaSession && typeof mediaSession.setActionHandler === 'function') {
      mediaSession.setActionHandler('play', () => { startMusic(); updatePlaybackState(); updatePositionThrottled({ force: true }) })
      mediaSession.setActionHandler('pause', () => { pauseMusic(); updatePlaybackState(); updatePositionThrottled({ force: true }) })
      mediaSession.setActionHandler('previoustrack', () => playLast())
      mediaSession.setActionHandler('nexttrack', () => playNext())
      mediaSession.setActionHandler('stop', () => { pauseMusic(); updatePlaybackState(); updatePositionThrottled({ force: true }) })
      mediaSession.setActionHandler('seekto', (details) => {
        if (details && typeof details.seekTime === 'number') {
          changeProgress(Math.max(0, Math.min(details.seekTime, Number(time.value) || 0)))
          updatePositionThrottled({ force: true })
        }
      })
      mediaSession.setActionHandler('seekforward', (details) => {
        const offset = (details && details.seekOffset) || 5
        const pos = (Number(progress.value) || 0) + offset
        changeProgress(Math.max(0, Math.min(pos, Number(time.value) || 0)))
        updatePositionThrottled({ force: true })
      })
      mediaSession.setActionHandler('seekbackward', (details) => {
        const offset = (details && details.seekOffset) || 5
        const pos = (Number(progress.value) || 0) - offset
        changeProgress(Math.max(0, Math.min(pos, Number(time.value) || 0)))
        updatePositionThrottled({ force: true })
      })
    }
  } catch (_) {}

  // Static strategy
  // 移除前面的歌曲或过滤在线歌曲只改变下标，不代表换曲。
  watch([songId, () => getCurrentTrack(refs), showSongTranslation],
    ([id], [previousId]) => updateMetadata({ trackChanged: id !== previousId }),
    { immediate: true })
  // 1.5) 歌曲真实时长通常在加载后才出现；刷新 metadata，但不重置系统进度。
  watch(time, () => updateMetadataDuration(), { immediate: true })
  // 2) 仅在播放状态切换时刷新一次位置（不走每秒更新）
  watch(playing, () => { updatePlaybackState(); updatePositionThrottled({ force: true }) }, { immediate: true })

  // 2.5) 轻量动态：进度限流更新
  // macOS：仅在爆发窗口内生效；Windows/其他：常规节流
  watch([progress, time], () => updatePositionThrottled(), { immediate: true })

  // 3) 监听渲染层的显式 seek/加载完成事件，以便精准刷新一次
  try {
    window.addEventListener('mediaSession:seeked', (e) => {
      const detail = (e && e.detail) || {}
      const duration = typeof detail.duration === 'number' ? detail.duration : Number(time.value) || 0
      const position = typeof detail.toTime === 'number' ? detail.toTime : Number(progress.value) || 0
      updatePosition({ override: { duration, position } })
    })
    // 本地音乐封面异步到达后，补一次 metadata（仅当当前曲目未切换）
    window.addEventListener('mediaSession:updateArtwork', () => {
      // 仅刷新 metadata，不动 position，避免产生闪烁；macOS 下只更新一次 artwork
      updateMetadata()
    })
  } catch (_) {}
}
