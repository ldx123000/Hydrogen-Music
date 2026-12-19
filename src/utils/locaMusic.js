import { markRaw } from 'vue'
import { localAssets } from './player/playbackCache'
import pinia from '../store/pinia'
import { useLocalStore } from '../store/localStore'
import { noticeOpen } from './dialog'
import { buildLocalLibraryIndex } from './localLibraryIndex'

const localStore = useLocalStore(pinia)
const refreshingTypes = new Set()
let bridgeInitialized = false

function finishRefreshType(type) {
    refreshingTypes.delete(type)
    if (refreshingTypes.size === 0) {
        localStore.isRefreshLocalFile = false
    }
}

function applyScan(_event, data) {
    const { type, dirTree, localFilesMetadata, count, unavailable, error } = data || {}
    const wasManualRefresh = refreshingTypes.has(type) || localStore.isRefreshLocalFile
    if (error) {
        noticeOpen('无法读取音乐目录，请在设置中检查并重新授权', 4)
        finishRefreshType(type)
        return
    }

    localAssets.clear()
    const { lookupIndex, classify } = buildLocalLibraryIndex(type, localFilesMetadata)
    // 目录节点的展开状态需要响应更新，歌曲和索引仍共享原始对象。
    if (type === 'local') {
        localStore.localMusicFolder = dirTree ?? null
        localStore.localMusicClassify = classify ? markRaw(classify) : null
    } else {
        localStore.downloadedMusicFolder = dirTree ?? null
    }
    localStore.updateLookupIndex(type, lookupIndex)

    if (unavailable?.length) {
        noticeOpen('已扫描 ' + count + ' 首，另有 ' + unavailable.length + ' 个目录无法读取，请检查目录授权', 4)
    } else if (wasManualRefresh) {
        const message = type === 'downloaded' ? '下载目录已更新，共' : '扫描完毕 共'
        noticeOpen(message + count + '首音乐', 3)
    }
    finishRefreshType(type)
}

export function scanMusic(params) {
    if (!params?.type) return
    if (!bridgeInitialized) {
        windowApi.localMusicCount((_event, count) => noticeOpen('已扫描' + count + '首', 2))
        windowApi.localMusicFiles(applyScan)
        bridgeInitialized = true
    }
    if (params.refresh || localStore.isRefreshLocalFile) {
        refreshingTypes.add(params.type)
    }
    if (localStore.isRefreshLocalFile) noticeOpen('正在扫描本地音乐,请稍等', 3)
    windowApi.scanLocalMusic(params)
}
