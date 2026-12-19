const scanLocalMusicTree = require('./dirTree')

const CACHE_VERSION = 3

// 缓存中每首歌只保存一次。目录、歌手、专辑和搜索索引在渲染进程共享同一批歌曲。
function readCache(cache, key) {
    const saved = cache.get(key)
    if (!saved || ![2, CACHE_VERSION].includes(saved.cacheVersion)) return null
    const { dirTree, localFilesMetadata, count } = saved
    if (!Array.isArray(localFilesMetadata) || !Array.isArray(dirTree) || dirTree.length !== localFilesMetadata.length) return null

    if (saved.cacheVersion === CACHE_VERSION) return saved
    // 沿用已有扫描结果和歌曲 ID，首次读取时去除重复的曲库副本。
    const compact = { cacheVersion: CACHE_VERSION, dirTree, localFilesMetadata, count }
    cache.set(key, compact)
    return compact
}

function createLocalLibrary(cache, scan = scanLocalMusicTree) {
    const active = new Map()

    async function load(type, roots, refresh, onProgress) {
        const key = 'localFiles.' + type
        const pending = active.get(type)
        if (!refresh) {
            if (pending && pending.length === roots.length && pending.every((root, i) => root === roots[i])) return
            active.delete(type)
        }
        const saved = readCache(cache, key)
        const cached = saved?.dirTree.length === roots.length &&
            saved.dirTree.every((folder, index) => folder.name === roots[index]) ? saved : null
        if (!refresh && cached && !cached.needsRefresh) return { ...cached, type }

        // 根目录增删或重排时，仍按路径复用保留目录的扫描结果。
        const previousRoots = saved && !cached
            ? new Map(saved.dirTree.map((folder, i) => [folder.name, saved.localFilesMetadata[i]]))
            : null
        const request = [...roots]
        active.set(type, request)
        const current = () => active.get(type) === request
        const result = { cacheVersion: CACHE_VERSION, dirTree: [], localFilesMetadata: [], count: 0 }
        const unavailable = []
        try {
            for (const [index, root] of roots.entries()) {
                const scanned = await scan(root, count => {
                    if (current()) onProgress?.(result.count + count)
                }, current, cached?.localFilesMetadata[index] ?? previousRoots?.get(root))
                if (!current()) return
                if (scanned.unavailable?.length) unavailable.push(...scanned.unavailable)
                result.dirTree.push(scanned.dirTree)
                result.localFilesMetadata.push(scanned.metadata)
                result.count += scanned.count
            }
            if (unavailable.length) {
                // 保留上次完整快照，下次启动时重试，避免把暂时离线的目录当成空目录。
                if (cached && !cached.needsRefresh) cache.set(key, { ...cached, needsRefresh: true })
                if (result.dirTree.every(folder => unavailable.includes(folder.dirPath))) {
                    return { type, error: '无法读取音乐目录' }
                }
                return { ...result, type, unavailable }
            }
            // 扫描器只在整个目录树未变时返回原节点。
            if (!cached || cached.needsRefresh || result.localFilesMetadata.some((folder, i) => folder !== cached.localFilesMetadata[i])) {
                cache.set(key, result)
            }
            return { ...result, type }
        } finally {
            if (current()) active.delete(type)
        }
    }

    function clear(type, keepCache = false) {
        active.delete(type)
        if (!keepCache) cache.delete('localFiles.' + type)
    }

    return { load, clear }
}

module.exports = { createLocalLibrary }
