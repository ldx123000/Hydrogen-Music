import request from "../utils/request";

/**
 * GET 请求的通用封装（不修改调用方传入的 params 对象）
 */
export function get(url, params = {}, autoTimestamp = false) {
    return request({
        url,
        method: 'get',
        params: autoTimestamp ? { ...params, timestamp: Date.now() } : params,
    });
}

export function getById(url, id, extraParams = {}, autoTimestamp = true) {
    return get(url, { id, ...extraParams }, autoTimestamp);
}

export function getWithPagination(url, { limit = 30, offset = 0, ...extraParams } = {}) {
    return get(url, { limit, offset, ...extraParams });
}

export function normalizeCommentNewResponse(response) {
    const data = response && typeof response === 'object' ? response.data || {} : {};
    return {
        ...(response || {}),
        comments: Array.isArray(data.comments) ? data.comments : [],
        total: Number.isFinite(Number(data.totalCount)) ? Number(data.totalCount) : 0,
        hasMore: !!data.hasMore,
        cursor: data.cursor ?? '',
    };
}

export async function getCommentsNew(type, { id, sortType = 3, pageSize = 20, pageNo = 1, cursor } = {}) {
    const response = await get('/comment/new', {
        id,
        type,
        sortType,
        pageSize,
        pageNo,
        ...(cursor !== undefined && cursor !== null && cursor !== '' ? { cursor } : {}),
    }, true);
    return normalizeCommentNewResponse(response);
}

export function getCommentFloor(type, { id, parentCommentId, limit = 20, time = -1 } = {}) {
    return get('/comment/floor', {
        id,
        type,
        parentCommentId,
        limit,
        time,
    }, true);
}

export function postComment(type, params) {
    return get('/comment', {
        t: params?.commentId ? 2 : 1,
        type,
        ...params,
    }, true);
}

export function likeComment(type, params) {
    return get('/comment/like', {
        type,
        ...params,
    }, true);
}