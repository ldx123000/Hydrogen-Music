import { localAssets } from './player/playbackCache'
import pinia from '../store/pinia'
import { useLocalStore } from '../store/localStore'
import { noticeOpen } from './dialog'
import { buildLocalLibraryIndex } from './localLibraryIndex'

const localStore = useLocalStore(pinia)
let bridgeInitialized = false

function applyScan(_event, data) {
    const { type, dirTree, localFilesMetadata, count, unavailable, error } = data
    if (error) {
        noticeOpen('无法读取音乐目录，请在设置中检查并重新授权', 4)
        localStore.isRefreshLocalFile = false
        return
    }

    localAssets.clear()
    const { lookupIndex, classify } = buildLocalLibraryIndex(type, localFilesMetadata)
    if (type === 'local') {
        localStore.localMusicFolder = dirTree
        localStore.localMusicClassify = classify
    } else {
        localStore.downloadedMusicFolder = dirTree
    }
    localStore.updateLookupIndex(type, lookupIndex)

    if (unavailable?.length) {
        noticeOpen('已扫描 ' + count + ' 首，另有 ' + unavailable.length + ' 个目录无法读取，请检查目录授权', 4)
    } else if (localStore.isRefreshLocalFile) {
        const message = type === 'downloaded' ? '下载目录已更新，共' : '扫描完毕 共'
        noticeOpen(message + count + '首音乐', 3)
    }
    localStore.isRefreshLocalFile = false
}

export function scanMusic(params) {
    if (!params?.type) return
    if (!bridgeInitialized) {
        windowApi.localMusicCount((_event, count) => noticeOpen('已扫描' + count + '首', 2))
        windowApi.localMusicFiles(applyScan)
        bridgeInitialized = true
    }
    if (localStore.isRefreshLocalFile) noticeOpen('正在扫描本地音乐,请稍等', 3)
    windowApi.scanLocalMusic(params)
}
