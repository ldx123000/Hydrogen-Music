import { get, getById, getWithPagination } from "./base";

/**
 * 获取全部新碟
 */
export function getNewAlbum({ limit = 30, offset = 0, area, ...params } = {}) {
    return get('/album/new', {
        limit,
        offset,
        ...(area ? { area } : {}),
        ...params,
    });
}

/**
 * 获取已收藏专辑列表
 */
export function getUserSubAlbum({ limit = 25, offset = 0, ...params } = {}) {
    return getWithPagination('/album/sublist', { limit, offset, ...params });
}

/**
 * 获取专辑详情
 */
export function getAlbumDetail(idOrParams, extraParams = {}) {
    if (idOrParams && typeof idOrParams === 'object') {
        return get('/album', idOrParams);
    }
    return getById('/album', idOrParams, extraParams, false);
}

/**
 * 收藏/取消收藏专辑
 */
export function subAlbum(params) {
    return get('/album/sub', params);
}

/**
 * 获取专辑动态信息（是否收藏，收藏数，评论数，分享数）
 */
export function albumDynamic(id, extraParams = {}) {
    return getById('/album/detail/dynamic', id, extraParams, true);
}