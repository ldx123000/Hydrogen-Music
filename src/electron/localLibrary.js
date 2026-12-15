const scanLocalMusicTree = require('./dirTree')

const CACHE_VERSION = 3

// 缓存中每首歌只保存一次。目录、歌手、专辑和搜索索引在渲染进程共享同一批歌曲。
function readCache(cache, key, roots) {
    const saved = cache.get(key)
    if (!saved || ![2, CACHE_VERSION].includes(saved.cacheVersion)) return null
    const { dirTree, localFilesMetadata, count } = saved
    if (!localFilesMetadata || !Array.isArray(dirTree) || dirTree.length !== roots.length ||
        !dirTree.every((folder, index) => folder.name === roots[index])) return null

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
        const cached = readCache(cache, key, roots)
        if (!refresh && cached) return { ...cached, type }

        const request = [...roots]
        active.set(type, request)
        const current = () => active.get(type) === request
        const result = { cacheVersion: CACHE_VERSION, dirTree: [], localFilesMetadata: [], count: 0 }
        try {
            for (const [index, root] of roots.entries()) {
                const scanned = await scan(root, count => {
                    if (current()) onProgress?.(result.count + count)
                }, current, cached?.localFilesMetadata[index])
                if (!current()) return
                result.dirTree.push(scanned.dirTree)
                result.localFilesMetadata.push(scanned.metadata)
                result.count += scanned.count
            }
            // 扫描器只在整个目录树未变时返回原节点。
            if (!cached || result.localFilesMetadata.some((folder, i) => folder !== cached.localFilesMetadata[i])) {
                cache.set(key, result)
            }
            return { ...result, type }
        } finally {
            if (current()) active.delete(type)
        }
    }

    function clear(type) {
        active.delete(type)
        cache.delete('localFiles.' + type)
    }

    return { load, clear }
}

module.exports = { createLocalLibrary }
