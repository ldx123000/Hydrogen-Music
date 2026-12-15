import { tracks, audioMetadata } from './player/playbackCache'
import { getMatchedMusicUrl, getMusicUrl } from '../api/song'
import { getPreferredQuality } from './quality'
import { hasNoCopyrightAlternativeHint } from './restrictedPlaybackAvailability'

const ADVANCED_QUALITY_LEVELS = new Set(['jyeffect', 'sky', 'dolby', 'jymaster'])
const LINEAR_FALLBACK_ORDER = ['hires', 'lossless', 'exhigh', 'higher', 'standard']
const LINEAR_LEVEL_RANK = new Map(LINEAR_FALLBACK_ORDER.map((level, index) => [level, index]))

const MATCHED_AUDIO_SAMPLE_RATE = 44100
const MATCHED_AUDIO_BITRATE_BY_LEVEL = Object.freeze({
    standard: 128000,
    higher: 192000,
    exhigh: 320000,
})
const IPHONE_PLAYBACK_REQUEST_PARAMS = Object.freeze({
    ua: 'NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)',
    cookie: 'os=iPhone OS; appver=9.0.90; osver=16.2; channel=distribution',
})

function extractTrackInfo(songInfo) {
    return songInfo && songInfo.data && songInfo.data[0] ? songInfo.data[0] : null
}

function normalizePositiveNumber(value) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function normalizeAudioType(value) {
    const normalized = String(value || '').trim().replace(/^\./, '').toLowerCase()
    return /^[a-z0-9]{1,8}$/.test(normalized) ? normalized : ''
}

function inferMatchedLevelFromMetadata(trackInfo, metadata) {
    const type = normalizeAudioType(metadata?.type) || normalizeAudioType(trackInfo?.type)
    const sampleRate = normalizePositiveNumber(metadata?.sampleRate)
    const bitsPerSample = normalizePositiveNumber(metadata?.bitsPerSample)
    const bitrate = normalizePositiveNumber(metadata?.bitrate)

    if (type === 'flac' || metadata?.lossless === true) {
        return sampleRate > 48000 || bitsPerSample > 16 ? 'hires' : 'lossless'
    }
    if (bitrate > 0) {
        if (bitrate <= 128000) return 'standard'
        if (bitrate <= 192000) return 'higher'
        return 'exhigh'
    }
    return trackInfo?.level || 'exhigh'
}

function requestRemoteAudioMetadata(url) {
    return audioMetadata.load(url, async () => {
        if (typeof windowApi === 'undefined' || !windowApi.getRemoteAudioMetadata) return null
        try {
            const metadata = await windowApi.getRemoteAudioMetadata({
                url, option: { timeout: 8000, headers: { Accept: 'audio/*,*/*' } },
            })
            return metadata && typeof metadata === 'object' ? metadata : null
        } catch (error) {
            console.warn('获取替代音源元数据失败:', error)
            return null
        }
    })
}

function applyMatchedAudioMetadata(trackInfo, metadata) {
    if (!trackInfo || !metadata || typeof metadata !== 'object') return trackInfo

    const sampleRate = normalizePositiveNumber(metadata.sampleRate)
    const bitrate = normalizePositiveNumber(metadata.bitrate)
    const size = normalizePositiveNumber(metadata.size)
    const bitsPerSample = normalizePositiveNumber(metadata.bitsPerSample)
    const type = normalizeAudioType(metadata.type) || trackInfo.type
    const level = inferMatchedLevelFromMetadata({ ...trackInfo, type }, metadata)

    return {
        ...trackInfo,
        type,
        encodeType: type,
        level,
        sr: sampleRate ? Math.round(sampleRate) : trackInfo.sr,
        br: bitrate ? Math.round(bitrate) : trackInfo.br,
        size: size ? Math.round(size) : trackInfo.size,
        ...(bitsPerSample ? { bitsPerSample: Math.round(bitsPerSample) } : {}),
        ...(metadata.duration ? { duration: metadata.duration } : {}),
        ...(metadata.mimeType ? { mimeType: metadata.mimeType } : {}),
        ...(metadata.container ? { container: metadata.container } : {}),
        ...(metadata.codec ? { codec: metadata.codec } : {}),
        ...(metadata.lossless === true ? { lossless: true } : {}),
    }
}

function normalizeMatchedTrackInfo(id, matchedInfo, preferredLevel) {
    if (!matchedInfo || typeof matchedInfo !== 'object') return null
    const url = matchedInfo.proxyUrl || matchedInfo.data
    if (!url || typeof url !== 'string') return null

    // 代理地址可能不带扩展名。先使用可识别的格式，实际探测结果优先。
    const type = /\.flac$/i.test(url.split(/[?#]/, 1)[0]) ? 'flac' : 'mp3'
    const normalizedPreferredLevel = getPreferredQuality(preferredLevel)
    const level = type === 'flac'
        ? (normalizedPreferredLevel === 'hires' ? 'hires' : 'lossless')
        : (normalizedPreferredLevel === 'standard' || normalizedPreferredLevel === 'higher' ? normalizedPreferredLevel : 'exhigh')
    const fallbackBr = type === 'flac' ? 0 : MATCHED_AUDIO_BITRATE_BY_LEVEL[level] || MATCHED_AUDIO_BITRATE_BY_LEVEL.exhigh
    return {
        id: Number(id) || id,
        url,
        br: fallbackBr,
        size: 0,
        md5: '',
        code: 200,
        expi: 0,
        type,
        gain: 0,
        fee: 0,
        uf: null,
        payed: 0,
        flag: 0,
        canExtend: false,
        freeTrialInfo: null,
        level,
        encodeType: type,
        sr: MATCHED_AUDIO_SAMPLE_RATE,
        source: 'matched-source',
    }
}

function isPlayableTrack(trackInfo) {
    return !!(trackInfo && trackInfo.url)
}

function getTrackLevel(trackInfo) {
    return typeof trackInfo?.level === 'string' ? trackInfo.level : ''
}

function isLinearFallbackMatch(requestedLevel, actualLevel) {
    const requestedRank = LINEAR_LEVEL_RANK.get(requestedLevel)
    const actualRank = LINEAR_LEVEL_RANK.get(actualLevel)
    if (requestedRank === undefined || actualRank === undefined) return false
    // 例如请求 hires，返回 lossless/exhigh 也视为命中（按链路向下自动降级）。
    return actualRank >= requestedRank
}

function getPlaybackRequestParams(preferredLevel) {
    if (!ADVANCED_QUALITY_LEVELS.has(preferredLevel)) return {}
    return IPHONE_PLAYBACK_REQUEST_PARAMS
}

async function requestTrack(id, level, requestParams = {}) {
    const songInfo = await getMusicUrl(id, level, requestParams)
    return extractTrackInfo(songInfo)
}

function getTrackCacheKey(id, preferredLevel) {
    const normalizedId = id === null || id === undefined ? '' : String(id)
    return normalizedId ? `${normalizedId}:${preferredLevel}` : ''
}

async function resolveTrackByQualityPreferenceUncached(id, normalizedPreferredLevel) {
    const playbackRequestParams = getPlaybackRequestParams(normalizedPreferredLevel)

    if (!ADVANCED_QUALITY_LEVELS.has(normalizedPreferredLevel)) {
        return requestTrack(id, normalizedPreferredLevel, playbackRequestParams)
    }

    let firstRequestError = null
    let preferredTrack = null
    try {
        preferredTrack = await requestTrack(id, normalizedPreferredLevel, playbackRequestParams)
    } catch (error) {
        firstRequestError = error
    }

    if (isPlayableTrack(preferredTrack) && getTrackLevel(preferredTrack) === normalizedPreferredLevel) {
        return preferredTrack
    }

    let firstPlayableFallbackTrack = null
    for (const fallbackLevel of LINEAR_FALLBACK_ORDER) {
        let fallbackTrack = null
        try {
            fallbackTrack = await requestTrack(id, fallbackLevel, playbackRequestParams)
        } catch (error) {
            if (!firstRequestError) firstRequestError = error
            continue
        }
        if (!isPlayableTrack(fallbackTrack)) continue

        if (!firstPlayableFallbackTrack) firstPlayableFallbackTrack = fallbackTrack
        if (isLinearFallbackMatch(fallbackLevel, getTrackLevel(fallbackTrack))) return fallbackTrack
    }

    if (firstPlayableFallbackTrack) return firstPlayableFallbackTrack
    if (!preferredTrack && firstRequestError) throw firstRequestError
    return preferredTrack
}

export async function resolveTrackByQualityPreference(id, preferredLevel, options = {}) {
    const level = getPreferredQuality(preferredLevel)
    return tracks.load(getTrackCacheKey(id, level),
        () => resolveTrackByQualityPreferenceUncached(id, level), options.force)
}

export async function resolveMatchedTrackByQualityPreference(id, preferredLevel, options = {}) {
    const level = getPreferredQuality(preferredLevel)
    const key = getTrackCacheKey(id, 'matched:' + level)
    const track = await tracks.load(key, async () =>
        normalizeMatchedTrackInfo(id, await getMatchedMusicUrl(id), level), options.force)
    if (!track) return null

    // 地址和音频信息分开缓存。下载必须等待真实格式，播放可以先用地址。
    const url = track.url.trim()
    const cached = audioMetadata.get(url)
    if (cached) return applyMatchedAudioMetadata(track, cached)
    const metadata = requestRemoteAudioMetadata(url)
    return options.waitForMetadata ? applyMatchedAudioMetadata(track, await metadata) : track
}

export async function resolveTrackWithMatchedFallback(song, preferredLevel, options = {}) {
    const playbackId = options.id ?? song?.id
    const trackInfo = playbackId
        ? await resolveTrackByQualityPreference(playbackId, preferredLevel, {
            force: options.force === true,
        })
        : null
    if (isPlayableTrack(trackInfo) || !hasNoCopyrightAlternativeHint(song)) return trackInfo
    return resolveMatchedTrackByQualityPreference(song?.id ?? playbackId, preferredLevel, {
        force: options.force === true,
        waitForMetadata: options.waitForMatchedMetadata === true,
    })
}
