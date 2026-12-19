const MAX_COMMENT_COUNT_CACHE_SIZE = 200
const commentCountCache = new Map()

export function readCommentCountCache(key) {
    if (!commentCountCache.has(key)) return null
    const value = commentCountCache.get(key)
    commentCountCache.delete(key)
    commentCountCache.set(key, value)
    return value
}

export function writeCommentCountCache(key, total) {
    if (!key) return
    const count = Number(total)
    const normalized = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
    if (commentCountCache.has(key)) commentCountCache.delete(key)
    commentCountCache.set(key, normalized)
    while (commentCountCache.size > MAX_COMMENT_COUNT_CACHE_SIZE) {
        const oldestKey = commentCountCache.keys().next().value
        if (oldestKey === undefined) break
        commentCountCache.delete(oldestKey)
    }
}
