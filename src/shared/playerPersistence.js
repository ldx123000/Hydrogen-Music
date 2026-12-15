import { persistSelectedFields } from './storePersistence'

// 与旧版 playerStore 的 persist.pick 保持一致。进度和播放队列有独立的保存路径。
const PLAYER_SETTINGS = [
    'volume', 'playMode', 'shuffleIndex', 'listInfo', 'songId', 'currentIndex', 'time',
    'quality', 'lyricType', 'lyricLineOffsets', 'musicVideo', 'lyricBlur', 'showSongTranslation',
    'gaplessPlayback', 'audioVisualizer', 'localHifiOutput', 'localHifiOutputMode',
    'localHifiMpvPath', 'localHifiAudioDevice', 'coverBlur',
]

function normalizePersistedVolume(value, defaultVolume) {
    const volume = Number(value)
    if (!Number.isFinite(volume)) return defaultVolume
    if (volume > 1 && volume <= 100) return volume / 100
    return Math.max(0, Math.min(1, volume))
}

export function persistPlayerStore(store, watch) {
    if (store.$id !== 'playerStore') return
    const defaultVolume = store.volume
    return persistSelectedFields(store, PLAYER_SETTINGS, watch, (settings, saved, startup) => {
        if (saved.volume !== undefined) settings.volume = normalizePersistedVolume(saved.volume, defaultVolume)
        // 仅启动时兼容旧版进度，手动恢复设置不能覆盖当前播放位置。
        const progress = Number(saved.progress)
        if (startup && Number.isFinite(progress) && progress > 0) settings.progress = progress
    })
}
