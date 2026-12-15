import { watch } from 'vue'
import { useLocalStore } from '../store/localStore'
import { usePlayerStore } from '../store/playerStore'
import { getSirenLyricText, getSirenSong } from '../api/siren'
import { noticeOpen } from './dialog'
import { scanMusic } from './locaMusic'
import { resolveTrackWithMatchedFallback } from './musicUrlResolver'
import { getSirenAudioExtension, getSirenSourceId, SIREN_SOURCE } from './siren'
import { getLyricWithCloudFallback } from './player/lyricFallback'
import { getLyricText } from './player/lyricPayload'

async function downloadLyrics(item, sirenId) {
    try {
        if (sirenId) {
            const text = item.lyricUrl ? await getSirenLyricText(item.lyricUrl) : ''
            return { id: sirenId, lrc: text || null, tlyric: null, romalrc: null }
        }
        const lyric = await getLyricWithCloudFallback(item)
        return {
            id: item.id,
            lrc: getLyricText(lyric?.lrc) || null,
            tlyric: getLyricText(lyric?.tlyric) || null,
            romalrc: getLyricText(lyric?.romalrc) || null,
        }
    } catch (error) {
        console.warn('下载歌词失败，继续下载音频:', error)
        return null
    }
}

async function prepareDownload(item, quality) {
    let track, lyrics
    const sirenId = item.source === SIREN_SOURCE ? getSirenSourceId(item) : ''
    if (item.source === SIREN_SOURCE) {
        if (!sirenId) throw new Error('缺少塞壬歌曲 ID')
        const detail = await getSirenSong(sirenId)
        const url = detail?.sourceUrl || item.streamUrl || item.sourceUrl
        if (!url) throw new Error('缺少塞壬歌曲地址')
        item.streamUrl = item.sourceUrl = url
        if (detail?.lyricUrl) item.lyricUrl = detail.lyricUrl
        track = { url, type: getSirenAudioExtension(url), source: SIREN_SOURCE }
        lyrics = await downloadLyrics(item, sirenId)
    } else {
        // 普通歌曲的地址和歌词互不依赖，下载前仍需等音频格式探测完成。
        const lyricRequest = downloadLyrics(item)
        track = await resolveTrackWithMatchedFallback(item, quality, { waitForMatchedMetadata: true })
        if (!track?.url) throw new Error('缺少歌曲下载地址')
        lyrics = await lyricRequest
    }

    const artists = Array.isArray(item.ar) ? item.ar : item.artists
    return {
        url: track.url,
        name: item.name,
        type: track.type,
        id: item.id ?? 'siren:' + sirenId,
        source: track.source || 'netease',
        lyrics,
        coverUrl: item.coverUrl || item.al?.picUrl || null,
        artists: Array.isArray(artists) ? artists.map(artist => typeof artist === 'string' ? artist : artist?.name).filter(Boolean) : [],
        album: item.al?.name || item.album?.name || item.album?.title || (typeof item.album === 'string' ? item.album : null),
    }
}

export function initDownloadManager() {
    const store = useLocalStore()
    const player = usePlayerStore()
    let active = null
    let refreshTimer

    function finish(task) {
        active = null
        // 已发给主进程的任务必须等取消完成，旧回调不能移除下一首。
        if (task.cancelled || store.downloadList[0] !== task.item) return syncQueue()
        store.downloadList.shift()
        if (store.downloadList.length) return

        store.isDownloading = false
        noticeOpen('全部下载完毕', 2)
        refreshTimer = setTimeout(() => {
            if (!store.downloadedFolderSettings) return
            noticeOpen('正在刷新下载目录...', 2)
            refreshTimer = setTimeout(() => scanMusic({ type: 'downloaded', refresh: true }), 500)
        }, 1500)
    }

    function syncQueue() {
        const item = store.downloadList[0]
        if (!item) store.isDownloading = false
        if (active?.cancelled) return
        if (active && active.item !== item) {
            if (active.sent) {
                active.cancelled = true
                windowApi.downloadCancel()
                return
            }
            active = null
        }
        if (active?.sent) {
            if (store.isDownloading) windowApi.downloadResume()
            else windowApi.downloadPause()
            return
        }
        if (!store.isDownloading) return
        if (active) {
            if (active.file) {
                active.sent = true
                windowApi.download(active.file)
            }
            return
        }

        clearTimeout(refreshTimer)
        const task = { item }
        active = task
        prepareDownload(item, player.quality).then(file => {
            if (active !== task) return
            task.file = file
            syncQueue()
        }).catch(error => {
            if (active !== task || store.downloadList[0] !== item) return
            console.error('歌曲下载失败:', error)
            noticeOpen('该歌曲无法下载！', 2)
            finish(task)
        })
    }

    windowApi.downloadNext(() => {
        if (active?.sent) finish(active)
    })
    windowApi.downloadError(code => {
        noticeOpen(code === 'noSavePath' ? '请先在设置中设置下载目录' : '下载失败', 2)
    })
    watch([() => store.downloadList[0], () => store.isDownloading], syncQueue, { immediate: true })
}
