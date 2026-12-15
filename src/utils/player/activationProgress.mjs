export function normalizePlaybackNumber(value) {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
}

export function normalizePlaybackDuration(value) {
    return Math.max(0, normalizePlaybackNumber(value))
}

export function normalizeSongDurationSeconds(value, options = {}) {
    const parsed = normalizePlaybackNumber(value)
    if (parsed <= 0) return 0
    return options.milliseconds === true || parsed > 1000 ? parsed / 1000 : parsed
}

export function getSongDurationSeconds(song) {
    if (!song || typeof song !== 'object') return 0
    const dtDuration = normalizeSongDurationSeconds(song.dt, { milliseconds: true })
    if (dtDuration > 0) return dtDuration
    return normalizeSongDurationSeconds(song.duration)
}

export function isRemoteNativeDurationMismatch(native, expected) {
    return native > 0 && expected > 0 && (native < expected * 0.85 || native > expected * 1.15)
}

export function clampPlaybackProgress(value, duration = 0) {
    const progress = normalizePlaybackDuration(value)
    const normalizedDuration = normalizePlaybackDuration(duration)
    return normalizedDuration > 0 ? Math.min(progress, normalizedDuration) : progress
}

export function resolveActivatedPlaybackPosition({
    resumeSeek = null,
    restoreStoredProgress = false,
    storedProgress = 0,
    playbackProgress = 0,
    duration = 0,
} = {}) {
    if (resumeSeek !== null) {
        return {
            progress: clampPlaybackProgress(resumeSeek, duration),
            shouldSeekPlayback: true,
        }
    }

    if (restoreStoredProgress) {
        return {
            progress: clampPlaybackProgress(storedProgress, duration),
            shouldSeekPlayback: true,
        }
    }

    return {
        progress: clampPlaybackProgress(playbackProgress, duration),
        shouldSeekPlayback: false,
    }
}
