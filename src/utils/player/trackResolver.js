import { checkMusic } from '../../api/song'
import { getSirenLyricText, getSirenSong } from '../../api/siren'
import { getPreferredQuality } from '../quality'
import { resolveMatchedTrackByQualityPreference, resolveTrackByQualityPreference } from '../musicUrlResolver'
import { getSirenSourceId, isSirenSong } from '../siren'
import { getNoCopyrightRecommendedSongId, hasNoCopyrightAlternativeHint } from '../restrictedPlaybackAvailability'
import { createEmptyLyric } from './lyricPayload'

export async function resolveSirenSongPlayback(targetSong, options = {}) {
    const sourceId = getSirenSourceId(targetSong)
    if (!sourceId) throw new Error('缺少塞壬歌曲 ID')

    const songData = await getSirenSong(sourceId, options)
    const streamUrl = songData?.sourceUrl || targetSong?.streamUrl || targetSong?.sourceUrl || ''
    const lyricUrl = songData?.lyricUrl || targetSong?.lyricUrl || ''

    if (streamUrl) {
        targetSong.streamUrl = streamUrl
        targetSong.sourceUrl = streamUrl
    }
    if (lyricUrl) targetSong.lyricUrl = lyricUrl

    return {
        streamUrl,
        lyricUrl,
    }
}

export async function getSirenLyricPayload(lyricUrl) {
    if (!lyricUrl) return createEmptyLyric()
    const lyricText = await getSirenLyricText(lyricUrl)
    return {
        lrc: {
            lyric: lyricText || '',
        },
    }
}

export function buildRemotePlaybackInfo(trackInfo, source = '') {
    return trackInfo?.url
        ? {
            url: trackInfo.url,
            trackInfo,
            source: source || trackInfo.source || 'netease',
            isSiren: false,
        }
        : null
}

export function isMatchedSourcePlaybackInfo(playbackInfo = {}) {
    return playbackInfo?.source === 'matched-source' || playbackInfo?.trackInfo?.source === 'matched-source'
}

export function hasMatchedPlaybackAlternative(song) {
    return hasNoCopyrightAlternativeHint(song)
}

export function hasAnyPlaybackAlternative(song) {
    return !!getNoCopyrightRecommendedSongId(song) || hasMatchedPlaybackAlternative(song)
}

async function resolveNoCopyrightRecommendedPlaybackInfo(song, preferredQuality, options = {}) {
    if (options.skipRecommended === true) return null
    const recommendedId = getNoCopyrightRecommendedSongId(song)
    if (!recommendedId) return null

    const trackInfo = await resolveTrackByQualityPreference(recommendedId, preferredQuality, {
        force: options.force === true,
    })
    return buildRemotePlaybackInfo(trackInfo, 'netease-recommended')
}

async function resolveMatchedPlaybackInfo(song, preferredQuality, options) {
    if (!hasNoCopyrightAlternativeHint(song)) return null
    try {
        const trackInfo = await resolveMatchedTrackByQualityPreference(song.id, preferredQuality, {
            force: options.force === true,
        })
        return buildRemotePlaybackInfo(trackInfo, 'matched-source')
    } catch (error) {
        console.warn('匹配替代音源失败:', error)
        return null
    }
}

export async function resolveRestrictedFallbackPlaybackInfo(song, preferredQuality, options = {}) {
    const pendingFallbacks = [
        resolveNoCopyrightRecommendedPlaybackInfo(song, preferredQuality, options)
            .then(playbackInfo => ({ playbackInfo, error: null }))
            .catch(error => ({ playbackInfo: null, error })),
        resolveMatchedPlaybackInfo(song, preferredQuality, options)
            .then(playbackInfo => ({ playbackInfo, error: null }))
            .catch(error => ({ playbackInfo: null, error })),
    ]
    let firstError = null

    while (pendingFallbacks.length > 0) {
        const { index, result } = await Promise.race(
            pendingFallbacks.map((fallbackPromise, idx) => fallbackPromise.then(res => ({ index: idx, result: res })))
        )
        pendingFallbacks.splice(index, 1)

        if (result.playbackInfo) return result.playbackInfo
        if (!firstError && result.error) firstError = result.error
    }

    if (firstError) throw firstError
    return null
}

export async function resolveSongPlaybackInfo(song, options = {}) {
    if (!song || typeof song !== 'object') return null
    if (song.type === 'local') {
        const localPath = song.url || song.path || song.dirPath
        if (!localPath) return null
        return {
            url: typeof windowApi !== 'undefined' && windowApi?.toFileUrl ? windowApi.toFileUrl(localPath) : localPath,
            localPath,
            trackInfo: null,
            isSiren: false,
        }
    }

    if (isSirenSong(song)) {
        const sirenPlayback = await resolveSirenSongPlayback(song, options.force ? { force: true } : {})
        return sirenPlayback?.streamUrl
            ? {
                url: sirenPlayback.streamUrl,
                lyricUrl: sirenPlayback.lyricUrl,
                trackInfo: null,
                isSiren: true,
            }
            : null
    }

    const playbackId = options.id ?? song.id
    if (!playbackId) return null
    const preferredQuality = getPreferredQuality(options.quality)
    const shouldUseKnownAlternative = options.checkAvailability === true && hasAnyPlaybackAlternative(song)

    if (options.preferAlternative === true || shouldUseKnownAlternative) {
        const fallbackPlaybackInfo = await resolveRestrictedFallbackPlaybackInfo(song, preferredQuality, options)
        if (fallbackPlaybackInfo) return fallbackPlaybackInfo
        if (options.alternativeOnly === true || shouldUseKnownAlternative) return null
    }

    if (options.checkAvailability) {
        const availability = await checkMusic(playbackId)
        if (availability?.success != true) {
            const fallbackPlaybackInfo = await resolveRestrictedFallbackPlaybackInfo(song, preferredQuality, options)
            if (fallbackPlaybackInfo) return fallbackPlaybackInfo

            return {
                unavailable: true,
                availability,
            }
        }
    }

    const recommendedPlaybackInfo = await resolveNoCopyrightRecommendedPlaybackInfo(song, preferredQuality, options)
    if (recommendedPlaybackInfo) return recommendedPlaybackInfo

    const trackInfo = await resolveTrackByQualityPreference(playbackId, preferredQuality, {
        force: options.force === true,
    })
    const playbackInfo = buildRemotePlaybackInfo(trackInfo, 'netease')
    if (playbackInfo) return playbackInfo

    return resolveMatchedPlaybackInfo(song, preferredQuality, options)
}

export function getPlaybackSource(playback) {
    return playback?.__hmPlaybackSource || 'netease'
}

export function getStreamRecoveryOptions(song, failedPlayback) {
    const failedSource = getPlaybackSource(failedPlayback)
    if (failedSource === 'matched-source') {
        return {
            failedSource,
            preferAlternative: true,
            alternativeOnly: true,
        }
    }

    const skipRecommended = failedSource === 'netease-recommended'
    const canUseAlternative = skipRecommended ? hasMatchedPlaybackAlternative(song) : hasAnyPlaybackAlternative(song)
    const shouldTryAlternative = canUseAlternative || skipRecommended
    return {
        failedSource,
        preferAlternative: shouldTryAlternative,
        alternativeOnly: shouldTryAlternative,
        skipRecommended,
    }
}

export function isTransientPlaybackRequestError(error) {
    const status = Number(error?.response?.status || error?.status || error?.response?.data?.code)
    if (status === 408 || status === 429 || status >= 500) return true

    const code = String(error?.code || error?.response?.data?.errorCode || '')
    if (/^(ERR_NETWORK|ECONNABORTED|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNRESET|EAI_AGAIN|ENOTFOUND)$/i.test(code)) return true

    const message = String(error?.response?.data?.msg || error?.response?.data?.message || error?.message || '')
    return /timeout|timed\s*out|etimedout|econnaborted|econnreset|eai_again|enotfound|getaddrinfo|network/i.test(message)
}
