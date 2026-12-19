import { get, getWithPagination, getCommentsNew, getCommentFloor, postComment, likeComment } from './base'

const DJ_PROGRAM_COMMENT_TYPE = 4

// 获取我订阅的电台列表
export function getDjSubList({ limit = 30, offset = 0 } = {}) {
  return getWithPagination('/dj/sublist', { limit, offset })
}

// 订阅/取消订阅电台
export function subDj(rid, isSubscribe = true) {
  return get('/dj/sub', { rid, t: isSubscribe ? 1 : 0 }, true)
}

// 电台详情
export function getDjDetail(rid) {
  return get('/dj/detail', { rid })
}

// 电台节目列表
export function getDjPrograms(rid, { limit = 30, offset = 0, asc = false } = {}) {
  return get('/dj/program', { rid, limit, offset, asc })
}

// 节目评论（电台节目）
export function getDjProgramComments(id, { limit = 20, offset = 0, before } = {}) {
  const params = { id, limit, offset }
  if (before) params.before = before
  return get('/comment/dj', params, true)
}

// 节目评论（新版，comment/new）
export function getDjProgramCommentsNew(params = {}) {
  return getCommentsNew(DJ_PROGRAM_COMMENT_TYPE, params)
}

// 节目评论楼层回复
export function getDjProgramCommentFloor(params = {}) {
  return getCommentFloor(DJ_PROGRAM_COMMENT_TYPE, params)
}

export function postDjProgramComment(id, content, commentId = null) {
  return postComment(DJ_PROGRAM_COMMENT_TYPE, {
    id,
    content,
    ...(commentId ? { commentId } : {}),
  })
}

export function likeDjProgramComment(id, cid, isLike = true) {
  return likeComment(DJ_PROGRAM_COMMENT_TYPE, {
    id,
    cid,
    t: isLike ? 1 : 0,
  })
}
