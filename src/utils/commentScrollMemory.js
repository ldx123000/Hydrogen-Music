const MAX_SCROLL_MEMORY_SIZE = 200;
const commentScrollPositionMap = new Map();
let lastCommentTargetKey = null;

export function setCommentScrollPosition(targetKey, scrollTop) {
    if (!targetKey) return;
    const normalized = Number.isFinite(scrollTop) ? Math.max(0, scrollTop) : 0;
    if (commentScrollPositionMap.has(targetKey)) commentScrollPositionMap.delete(targetKey);
    commentScrollPositionMap.set(targetKey, normalized);
    while (commentScrollPositionMap.size > MAX_SCROLL_MEMORY_SIZE) {
        const oldestKey = commentScrollPositionMap.keys().next().value;
        if (oldestKey === undefined) break;
        commentScrollPositionMap.delete(oldestKey);
    }
}

export function getCommentScrollPosition(targetKey) {
    if (!targetKey || !commentScrollPositionMap.has(targetKey)) return null;
    const cached = commentScrollPositionMap.get(targetKey);
    commentScrollPositionMap.delete(targetKey);
    commentScrollPositionMap.set(targetKey, cached);
    return typeof cached === 'number' ? cached : null;
}

export function setLastCommentTargetKey(targetKey) {
    lastCommentTargetKey = targetKey || null;
}

export function getLastCommentTargetKey() {
    return lastCommentTargetKey;
}
