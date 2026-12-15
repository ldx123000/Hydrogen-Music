import { createRequestCache } from '../requestCache.mjs'
import { assets, localAssets, songDetails } from './playbackCache'
import { mergeSongMetadata } from '../songMetadata'
import { getSongDetail } from '../../api/song'
import { getSirenLyricText, getSirenSong } from '../../api/siren'
import { getPreferredQuality } from '../quality'
import { resolveMatchedTrackByQualityPreference, resolveTrackByQualityPreference } from '../musicUrlResolver'
import { getNoCopyrightRecommendedSongId, hasNoCopyrightAlternativeHint } from '../restrictedPlaybackAvailability'
import { getSirenSourceId, isSirenSong } from '../siren'
import { getSongCoverUrl, withCoverParam } from '../coverBackdrop'
import { runIdleTask } from './idleTask'
import { createEmptyLyric, normalizeLyricPayload } from './lyricPayload'
import { getLyricWithCloudFallback } from './lyricFallback'

const covers = createRequestCache({ limit: 32, ttl: 10 * 60 * 1000, accept: Boolean })

function getSirenPrefetchSourceId(song) {
    if (!song || typeof song !== 'object') return ''
    return getSirenSourceId(song.sourceId || song.cid || song.musicId || song.songId || song.id)
}

export function getSongAssetKey(song) {
    if (!song || typeof song !== 'object') return ''
    if (song.type === 'local') {
        const localId = song.url || song.path || song.dirPath || song.id
        return localId ? `local:${localId}` : ''
    }
    if (isSirenSong(song)) {
        const sirenId = getSirenPrefetchSourceId(song) || song.id
        return sirenId ? `siren:${sirenId}` : ''
    }
    const songId = song.id || song.songId || song.musicId
    return songId ? `song:${songId}` : ''
}

function shouldHydrateRemoteSongMetadata(song) {
    if (!song?.id) return false
    const cover = song.al?.picUrl || song.album?.picUrl || song.song?.al?.picUrl || song.song?.album?.picUrl
    return song.type === 'fm' || !song.name || !song.ar?.length || !cover
}

export async function hydrateRemoteSongMetadata(song) {
    if (!shouldHydrateRemoteSongMetadata(song)) return

    try {
        const detail = await songDetails.load(String(song.id), async () => {
            const result = await getSongDetail(song.id)
            return result?.songs?.[0]
        })
        mergeSongMetadata(song, detail, { includeQuality: true })
    } catch (_) {
        // Metadata prefetch is best-effort; normal playback can still continue.
    }
}

function preloadCover(song, options) {
    const url = getSongCoverUrl(song)
    if (!url || typeof Image === 'undefined') return
    // 预取主封面，失败时仍由各视图按原顺序选择备用图。
    const urls = new Set([withCoverParam(url, 128), withCoverParam(url, 1024)])
    if (options.coverBlur) urls.add(withCoverParam(url, 512))
    if (song.type === 'fm') urls.add(url)
    for (const src of urls) {
        void covers.load(src, () => new Promise(resolve => {
            const image = new Image()
            const finish = success => {
                clearTimeout(timer)
                image.onload = image.onerror = null
                resolve(success)
            }
            const timer = setTimeout(() => finish(false), 10000)
            image.decoding = 'async'
            image.onload = () => finish(true)
            image.onerror = () => finish(false)
            image.src = src
        }))
    }
}

export function loadLocalSongAssets(song, force = false) {
    const file = song.url || song.path || song.dirPath
    if (!file) return Promise.resolve(null)
    return localAssets.load(file, async () => {
        const result = await windowApi.getLocalSongAssets(file)
        if (!result) return null
        return { localCover: result.localCover, lyric: normalizeLyricPayload(result.lyric), hasLyric: true }
    }, force)
}

async function getSirenLyric(song) {
    const sourceId = getSirenPrefetchSourceId(song)
    let lyricUrl = song?.lyricUrl || ''

    if (!lyricUrl && sourceId) {
        const songData = await getSirenSong(sourceId)
        lyricUrl = songData?.lyricUrl || ''
    } else if (sourceId) {
        void getSirenSong(sourceId).catch(() => null)
    }

    if (!lyricUrl) return createEmptyLyric()
    const lyricText = await getSirenLyricText(lyricUrl)
    return { lrc: { lyric: lyricText || '' } }
}

async function prefetchPlaybackUrl(song, preferredQuality) {
    if (!song?.id || song.type === 'local' || isSirenSong(song)) return null
    const quality = getPreferredQuality(preferredQuality)

    const recommendedId = getNoCopyrightRecommendedSongId(song)
    const canUseMatchedSource = hasNoCopyrightAlternativeHint(song)
    if (recommendedId || canUseMatchedSource) {
        const tasks = []
        if (recommendedId) tasks.push(resolveTrackByQualityPreference(recommendedId, quality).catch(() => null))
        if (canUseMatchedSource) tasks.push(resolveMatchedTrackByQualityPreference(song.id, quality).catch(() => null))
        const results = await Promise.allSettled(tasks)
        return results.find(result => result.status === 'fulfilled' && result.value?.url)?.value || null
    }

    return resolveTrackByQualityPreference(song.id, quality)
}

async function prefetchRemoteAssets(song, options) {
    const siren = isSirenSong(song)
    // 图片解码、播放地址和歌词互不依赖。歌词可用时立即交给播放端。
    if (siren) preloadCover(song, options)
    else {
        void hydrateRemoteSongMetadata(song).then(() => preloadCover(song, options))
        void prefetchPlaybackUrl(song, options.quality).catch(error => console.warn('预取播放地址失败:', error))
    }
    const lyric = siren ? await getSirenLyric(song) : await getLyricWithCloudFallback(song)
    return { lyric: normalizeLyricPayload(lyric), hasLyric: true }
}

export function getPrefetchedSongAssets(song) {
    return assets.get(getSongAssetKey(song))
}

export function prefetchSongAssets(song, options = {}) {
    const key = getSongAssetKey(song)
    if (!key) return Promise.resolve(null)
    return runIdleTask(() => song.type === 'local'
        ? loadLocalSongAssets(song, options.force)
        : assets.load(key, () => prefetchRemoteAssets(song, options), options.force),
    { immediate: options.immediate === true, timeout: 1800, fallbackDelay: 300 }).catch(error => {
        console.warn('预加载歌曲资源失败:', error)
        return null
    })
}

export function prefetchSongAssetList(songs, options = {}) {
    if (!Array.isArray(songs) || songs.length === 0) return []
    const limit = Number.isFinite(options.limit) && options.limit > 0 ? options.limit : songs.length
    const selectedSongs = []
    const seenKeys = new Set()

    for (const song of songs) {
        const key = getSongAssetKey(song)
        if (!key || seenKeys.has(key)) continue
        seenKeys.add(key)
        selectedSongs.push(song)
        if (selectedSongs.length >= limit) break
    }

    return selectedSongs.map(song => prefetchSongAssets(song, options))
}
