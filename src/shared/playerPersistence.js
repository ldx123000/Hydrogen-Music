// 与旧版 playerStore 的 persist.pick 保持一致。进度和播放队列有独立的保存路径。
const PLAYER_SETTINGS = [
    'volume', 'playMode', 'shuffleIndex', 'listInfo', 'songId', 'currentIndex', 'time',
    'quality', 'lyricType', 'lyricLineOffsets', 'musicVideo', 'lyricBlur', 'showSongTranslation',
    'gaplessPlayback', 'audioVisualizer', 'localHifiOutput', 'localHifiOutputMode',
    'localHifiMpvPath', 'localHifiAudioDevice', 'coverBlur',
]

function pickSettings(source) {
    const settings = {}
    for (const key of PLAYER_SETTINGS) {
        const value = source[key]
        if (value != null) settings[key] = value
    }
    return settings
}

function normalizePersistedVolume(value, defaultVolume) {
    const volume = Number(value)
    if (!Number.isFinite(volume)) return defaultVolume
    if (volume > 1 && volume <= 100) return volume / 100
    return Math.max(0, Math.min(1, volume))
}

// 在 Pinia 插件的作用域里使用各端自己的 Vue watch，随 store.$dispose() 一起释放。
export function persistPlayerStore(store, watch) {
    if (store.$id !== 'playerStore' || typeof localStorage === 'undefined') return

    const defaultVolume = store.volume
    let lastSaved

    function hydrate({ restoreProgress = false } = {}) {
        let saved
        try {
            lastSaved = localStorage.getItem(store.$id)
            if (!lastSaved) return
            saved = JSON.parse(lastSaved)
        } catch (error) {
            console.warn('读取播放器设置失败:', error)
            return
        }
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return

        const settings = pickSettings(saved)
        if (saved.volume !== undefined) settings.volume = normalizePersistedVolume(saved.volume, defaultVolume)
        // 仅启动时兼容旧版进度，手动恢复设置不能覆盖当前播放位置。
        if (restoreProgress) {
            const progress = Number(saved.progress)
            if (Number.isFinite(progress) && progress > 0) settings.progress = progress
        }
        store.$patch(settings)
    }

    function save(value) {
        if (value === lastSaved) return
        try {
            localStorage.setItem(store.$id, value)
            lastSaved = value
        } catch (error) {
            console.warn('保存播放器设置失败:', error)
        }
    }

    hydrate({ restoreProgress: true })

    // 序列化时只收集选中字段及其嵌套值的依赖，避免 $subscribe 遍历整个播放队列。
    const serialize = () => JSON.stringify(pickSettings(store))
    watch(serialize, save)
    return { $persist: () => save(serialize()), $hydrate: hydrate }
}
