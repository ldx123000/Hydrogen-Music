import { get, getById } from "./base";

/**
 * 获取排行榜中的歌手榜
 * @param {number} type - 1:华语 2:欧美 3:韩国 4:日本
 */
export function getRecommendedArtists(type) {
    return get('/top/artists', { type });
}

/**
 * 获取收藏的歌手列表
 */
export function getUserSubArtists(params = {}) {
    return get('/artist/sublist', params);
}

/**
 * 获取歌手详情和热门歌曲
 */
export function getArtistDetail(params) {
    return get('/artists', params);
}

/**
 * 获取歌手热门50首歌曲
 */
export function getArtistTopSong(params) {
    return get('/artist/top/song', params);
}

/**
 * 获取歌手专辑列表
 */
export function getArtistAlbum(params) {
    return get('/artist/album', params);
}

/**
 * 获取歌手粉丝数量
 */
export function getArtistFansCount(id, extraParams = {}) {
    return getById('/artist/follow/count', id, extraParams, true);
}

/**
 * 收藏/取消收藏歌手
 */
export function subArtist(params) {
    return get('/artist/sub', params);
}