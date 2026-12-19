import { get, getById, getCommentsNew, getCommentFloor, postComment, likeComment } from "./base";
import request from '../utils/request';

const SONG_COMMENT_TYPE = 0;

/**
 * 获取推荐新音乐
 * @param {number} limit - 取出数量，默认10
 */
export function getNewestSong(limit = 10) {
    return get('/personalized/newsong', { limit });
}

/**
 * 获取歌曲详情
 * @param {string|array} ids - 歌曲ID，可以是单个ID或ID数组
 */
export function getSongDetail(ids, options = {}) {
    const idsParam = Array.isArray(ids) ? ids.join(',') : ids;
    return request({
        url: '/song/detail',
        method: 'get',
        params: { ids: idsParam },
        suppressGlobalNotice: options.silent === true,
    });
}

/**
 * 检查音乐是否可用
 * @param {string|number} id - 音乐ID
 */
export function checkMusic(id) {
    return getById('/check/music', id, {}, false);
}

/**
 * 获取音乐播放URL
 * @param {string|number} id - 音乐ID
 * @param {string} level - 播放音质等级
 * @param {object} requestParams - 额外透传给 /song/url/v1 的请求参数（如 ua、cookie）
 */
export function getMusicUrl(id, level = 'lossless', requestParams = {}) {
    return get('/song/url/v1', { ...requestParams, id, level });
}

/**
 * 匹配不可播歌曲的可用音源
 */
export function getMatchedMusicUrl(id, requestParams = {}) {
    return get('/song/url/match', { ...requestParams, id });
}

/**
 * 喜欢/取消喜欢音乐
 */
export function likeMusic(id, like = true) {
    return getById('/like', id, { like }, true);
}

/**
 * 获取音乐歌词
 */
export function getLyric(id) {
    return getById('/lyric', id, {}, false);
}

/**
 * 获取私人FM
 */
export function getPersonalFM() {
    return get('/personal_fm', {}, true);
}

/**
 * 按模式获取私人FM（用于救援补充）
 */
export function getPersonalFMByMode({ mode = 'DEFAULT', submode, limit = 3 } = {}) {
    return get('/personal/fm/mode', {
        mode,
        ...(submode ? { submode } : {}),
        ...(limit !== undefined && limit !== null ? { limit } : {}),
    }, true);
}

/**
 * 将歌曲移至垃圾桶（从私人FM中移除）
 */
export function fmTrash(id) {
    return getById('/fm_trash', id, {}, false);
}

/**
 * 获取音乐评论
 */
export function getMusicComments(params = {}) {
    return get('/comment/music', params, true);
}

/**
 * 获取新版音乐评论（comment/new）
 */
export function getMusicCommentsNew(params = {}) {
    return getCommentsNew(SONG_COMMENT_TYPE, params);
}

/**
 * 获取音乐评论楼层回复（comment/floor）
 */
export function getMusicCommentFloor(params = {}) {
    return getCommentFloor(SONG_COMMENT_TYPE, params);
}

/**
 * 发送音乐评论
 */
export function postMusicComment(params) {
    return postComment(SONG_COMMENT_TYPE, params);
}

/**
 * 给音乐评论点赞/取消点赞
 */
export function likeMusicComment(params) {
    return likeComment(SONG_COMMENT_TYPE, params);
}
