import pinia from '../../store/pinia'
import { useUserStore } from '../../store/userStore'
import { usePlayerStore } from '../../store/playerStore'
import { useLibraryStore } from '../../store/libraryStore'
import { useOtherStore } from '../../store/otherStore'
import { likeMusic } from '../../api/song'
import { isPlaylistTrackOperationSuccess, updatePlaylist } from '../../api/playlist'
import { getLikelist, getUserPlaylist } from '../../api/user'
import { noticeOpen } from '../dialog'
import { schedulePlaylistCacheInvalidation } from '../cacheInvalidation'
import {
    DEFAULT_FAVORITE_PLAYLIST_NAME,
    normalizeFavoritePlaylistMeta,
    withSongLiked,
    resolveFavoritePlaylistMeta as resolveFavoritePlaylistMetaBase,
} from '../favoritePlaylist'

const userStore = useUserStore(pinia)
const playerStore = usePlayerStore(pinia)
const libraryStore = useLibraryStore(pinia)
const otherStore = useOtherStore(pinia)

const LIKE_SYNC_RETRY_DELAY = 280
const LIKE_SYNC_RETRY_LIMIT = 2
const LIKE_REQUEST_COOLDOWN_MS = 1200

const likeActions = new Map()
let likeRequestQueue = Promise.resolve()
let nextLikeRequestAvailableAt = 0

function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms))
}

function cloneLikelist(likelist = userStore.likelist) {
    return Array.isArray(likelist) ? likelist.slice() : []
}

export function getLikeActionErrorMessage(result, fallback = '未知错误') {
    return result?.body?.message || result?.body?.msg || result?.message || result?.msg || fallback
}

export function isSongLiked(songId, likelist) {
    const targetSongId = String(songId ?? '')
    if (!targetSongId) return false
    if (arguments.length < 2 || likelist === userStore.likelist) {
        return userStore.likelistSet.has(targetSongId)
    }
    if (!Array.isArray(likelist)) return false
    return likelist.some(id => String(id) === targetSongId)
}

export function applyOptimisticLikeState(songId, like, likelist = userStore.likelist) {
    return withSongLiked(likelist, songId, like)
}

// 只合并同一首歌尚未发出的操作，其他歌曲仍按原有节流顺序提交。
export function createLikeActionToken(songId = '') {
    const key = String(songId)
    const token = { key, account: userStore.user }
    likeActions.set(key, token)
    return token
}

export function isActiveLikeActionToken(token) {
    return token?.account === userStore.user && likeActions.get(token.key) === token
}

async function fetchLikelistSnapshot() {
    if (!userStore.user?.userId) return null
    const response = await getLikelist(userStore.user.userId)
    return Array.isArray(response?.ids) ? response.ids.slice() : null
}

export async function queueLikeRequest(actionToken, requestFactory) {
    const runTask = async () => {
        const waitMs = Math.max(0, nextLikeRequestAvailableAt - Date.now())
        if (waitMs > 0) await wait(waitMs)
        if (!isActiveLikeActionToken(actionToken)) return { skipped: true }

        let hasRequested = false
        try {
            const result = await requestFactory()
            hasRequested = true
            return result
        } finally {
            if (hasRequested) {
                nextLikeRequestAvailableAt = Date.now() + LIKE_REQUEST_COOLDOWN_MS
            }
        }
    }

    const queuedTask = likeRequestQueue.then(runTask, runTask)
    likeRequestQueue = queuedTask.catch(() => null)
    return queuedTask
}

async function resolveLikelistAfterLikeAction(songId, like, fallbackLikelist, actionToken) {
    let latestSnapshot = null

    for (let attempt = 0; attempt < LIKE_SYNC_RETRY_LIMIT; attempt++) {
        if (!isActiveLikeActionToken(actionToken)) return fallbackLikelist
        try {
            const snapshot = await fetchLikelistSnapshot()
            if (Array.isArray(snapshot)) {
                latestSnapshot = snapshot
                if (isSongLiked(songId, snapshot) === !!like) return snapshot
            }
        } catch (error) {
            console.error('刷新喜欢列表失败:', error)
        }

        if (attempt < LIKE_SYNC_RETRY_LIMIT - 1) {
            await wait(LIKE_SYNC_RETRY_DELAY)
        }
    }

    if (Array.isArray(latestSnapshot)) {
        return applyOptimisticLikeState(songId, like, latestSnapshot)
    }

    return cloneLikelist(fallbackLikelist)
}

function cacheFavoritePlaylistMeta(playlist) {
    const meta = normalizeFavoritePlaylistMeta(playlist)
    if (!meta) return null
    userStore.updateFavoritePlaylistMeta(meta)
    return meta
}

export function resolveFavoritePlaylistMeta(playlists) {
    return resolveFavoritePlaylistMetaBase(playlists, userStore.user?.userId)
}

export async function getFavoritePlaylistId() {
    const account = userStore.user
    const cachedId = userStore.favoritePlaylistId
    const cachedName = typeof userStore.favoritePlaylistName == 'string' ? userStore.favoritePlaylistName.trim() : ''

    if (cachedId && cachedName) {
        return {
            id: cachedId,
            name: cachedName,
        }
    }

    const cachedFavoritePlaylist = resolveFavoritePlaylistMeta(libraryStore.playlistUserCreated)
    if (cachedFavoritePlaylist) return cacheFavoritePlaylistMeta(cachedFavoritePlaylist)

    if (cachedId) {
        return {
            id: cachedId,
            name: cachedName || DEFAULT_FAVORITE_PLAYLIST_NAME,
        }
    }

    if (!userStore.user?.userId) {
        return cachedName ? { id: null, name: cachedName } : null
    }

    try {
        const result = await getUserPlaylist({
            uid: userStore.user.userId,
            limit: 5,
            offset: 0,
            timestamp: Date.now(),
        })
        if (userStore.user !== account) return null
        if (result?.playlist?.length) {
            const favoritePlaylist = resolveFavoritePlaylistMeta(result.playlist)
            if (favoritePlaylist) return cacheFavoritePlaylistMeta(favoritePlaylist)
        }
    } catch (_) {
    }

    if (cachedName) return { id: cachedId || null, name: cachedName }
    if (cachedId) return { id: cachedId, name: DEFAULT_FAVORITE_PLAYLIST_NAME }
    return null
}

export async function getFavoritePlaylistNoticeText(like) {
    if (!like) return '已取消喜欢'

    const favoritePlaylist = await getFavoritePlaylistId()
    return `已添加到${favoritePlaylist?.name || DEFAULT_FAVORITE_PLAYLIST_NAME}`
}

async function markFavoritePlaylistDetailStale(like, actionToken) {
    const favoritePlaylist = await getFavoritePlaylistId()
    if (!isActiveLikeActionToken(actionToken)) return
    schedulePlaylistCacheInvalidation()
    libraryStore.markPlaylistOverviewStale()
    const playlistId = favoritePlaylist?.id
    if (!playlistId) return
    // 保留正在查看的歌单，喜欢列表同步完之后再刷新其详情。
    libraryStore.invalidateLibraryDetailCache(playlistId, 'playlist')
    libraryStore.updatePlaylistOverviewTrackCount(playlistId, like ? 1 : -1)
}

export { isPlaylistTrackOperationSuccess }

export async function updateFavoritePlaylistTrack(songId, like, actionToken) {
    const account = userStore.user
    const favoritePlaylist = await getFavoritePlaylistId()
    if (account !== userStore.user || (actionToken && !isActiveLikeActionToken(actionToken))) return { skipped: true }
    if (!favoritePlaylist?.id) {
        return {
            success: false,
            result: null,
            favoritePlaylist: null,
            message: '未找到我喜欢的音乐歌单',
        }
    }

    const result = await updatePlaylist({
        op: like ? 'add' : 'del',
        pid: favoritePlaylist.id,
        tracks: songId,
        timestamp: Date.now(),
    })
    return {
        success: isPlaylistTrackOperationSuccess(result),
        result,
        favoritePlaylist,
        message: getLikeActionErrorMessage(result, '未知错误'),
    }
}

async function updateFavoritePlaylistIfViewing(actionToken) {
    const favoritePlaylist = await getFavoritePlaylistId()
    if (!isActiveLikeActionToken(actionToken)) return
    const favoritePlaylistId = favoritePlaylist?.id || userStore.favoritePlaylistId
    if (!favoritePlaylistId) return

    if (libraryStore.activePlaylist?.id == favoritePlaylistId) {
        try {
            schedulePlaylistCacheInvalidation()
            libraryStore.invalidatePlaylistDetailCache(favoritePlaylistId)
            await libraryStore.updatePlaylistDetail(favoritePlaylistId, { deferRemaining: true })
        } catch (error) {
            console.error('更新我喜欢的音乐歌单失败:', error)
        }
    }
}

export async function syncLikelistAfterLikeAction({ songId, like, actionToken, fallbackLikelist, refreshFavoritePlaylist = true } = {}) {
    const before = userStore.likelist
    const nextLikelist = await resolveLikelistAfterLikeAction(songId, like, fallbackLikelist, actionToken)
    if (!isActiveLikeActionToken(actionToken) || before !== userStore.likelist) return cloneLikelist()

    userStore.updateLikelist(nextLikelist)
    if (refreshFavoritePlaylist) await updateFavoritePlaylistIfViewing(actionToken)
    return nextLikelist
}

export async function likeSong(like, targetSongId = playerStore.songId) {
    const songIdValue = targetSongId
    const isExplicitTargetSong = arguments.length > 1
    const noticeLikeFailure = message => {
        if (!isExplicitTargetSong) noticeOpen(message, 2)
    }

    if (!songIdValue) {
        console.error('likeSong失败: 没有当前歌曲ID')
        noticeLikeFailure('操作失败：没有选中的歌曲')
        return
    }

    if (!userStore.user || !userStore.user.userId) {
        console.error('likeSong失败: 用户信息未加载')
        noticeLikeFailure('操作失败：用户信息未加载，请稍后重试')
        return
    }

    if (!Array.isArray(userStore.likelist)) {
        console.error('likeSong失败: 喜欢列表未加载')
        noticeLikeFailure('操作失败：喜欢列表未加载，请稍后重试')
        return
    }

    const actionToken = createLikeActionToken(songIdValue)
    const applySuccessfulLikeAction = async noticeText => {
        if (!isActiveLikeActionToken(actionToken)) return false
        await markFavoritePlaylistDetailStale(like, actionToken)
        if (!isActiveLikeActionToken(actionToken)) return false
        const fallbackLikelist = applyOptimisticLikeState(songIdValue, like)
        userStore.updateLikelist(fallbackLikelist)
        noticeOpen(noticeText, 2)
        await syncLikelistAfterLikeAction({
            songId: songIdValue,
            like,
            actionToken,
            fallbackLikelist,
        })
        if (!isActiveLikeActionToken(actionToken)) return false
        if (!isExplicitTargetSong && songIdValue == playerStore.songId) otherStore.addPlaylistShow = false
        return true
    }
    const applyFavoritePlaylistFallback = async failureReason => {
        if (!isActiveLikeActionToken(actionToken)) return false
        console.warn('官方 /like API 失败，尝试使用歌单 tracks:', failureReason)
        try {
            const fallbackResult = await updateFavoritePlaylistTrack(songIdValue, like, actionToken)
            if (!isActiveLikeActionToken(actionToken)) return false
            if (fallbackResult.success) {
                const noticeText = like ? `已添加到${fallbackResult.favoritePlaylist?.name || DEFAULT_FAVORITE_PLAYLIST_NAME}` : '已取消喜欢'
                return applySuccessfulLikeAction(noticeText)
            }

            console.error('歌单 tracks 降级也失败:', fallbackResult.result || fallbackResult.message)
            const errorMsg = fallbackResult.message || failureReason || '未知错误'
            noticeLikeFailure(`喜欢/取消喜欢 音乐失败：${errorMsg}`)
        } catch (fallbackError) {
            if (!isActiveLikeActionToken(actionToken)) return false
            console.error('歌单 tracks 降级异常:', fallbackError)
            const errorMsg = fallbackError?.response?.data?.message || fallbackError?.message || failureReason || '网络错误'
            noticeLikeFailure(`喜欢/取消喜欢 音乐失败：${errorMsg}`)
        }
        return false
    }

    try {
        let result
        try {
            result = await queueLikeRequest(actionToken, () => likeMusic(songIdValue, like))
        } catch (error) {
            if (!isActiveLikeActionToken(actionToken)) return
            console.error('调用 /like API 异常:', error)
            const errorMsg = error?.response?.data?.message || error?.message || '网络错误'
            await applyFavoritePlaylistFallback(errorMsg)
            return
        }
        if (result?.skipped || !isActiveLikeActionToken(actionToken)) return
        if (result?.code == 200) {
            await applySuccessfulLikeAction(await getFavoritePlaylistNoticeText(like))
        } else {
            await applyFavoritePlaylistFallback(getLikeActionErrorMessage(result))
        }
    } finally {
        if (likeActions.get(actionToken.key) === actionToken) likeActions.delete(actionToken.key)
    }
}
