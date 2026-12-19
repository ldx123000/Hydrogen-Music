import { ref, reactive, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import { getMusicCommentsNew, getMusicCommentFloor, postMusicComment, likeMusicComment } from '../api/song'
import { getDjProgramCommentsNew, getDjProgramCommentFloor, postDjProgramComment, likeDjProgramComment } from '../api/dj'
import { useUserStore } from '../store/userStore'
import { usePlayerStore } from '../store/playerStore'
import { noticeOpen } from '../utils/dialog'
import { getCommentScrollPosition, setCommentScrollPosition, getLastCommentTargetKey, setLastCommentTargetKey } from '../utils/commentScrollMemory'
import { formatCommentTime } from '../utils/commentFormat'

const FLOOR_REPLY_LIMIT = 5
const COMMENT_PAGE_SIZE = 20
const COMMENTS_PREFETCH_PX = 200

const getUserName = user => (user && user.nickname) || '未知用户'

const getUserAvatar = (user, size = 40) => {
    if (user && user.avatarUrl) return `${user.avatarUrl}?param=${size}y${size}`
    return 'data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs='
}

const toPositiveInt = value => {
    const num = Number(value)
    return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0
}

const createFloorState = replyCount => ({
    expanded: true,
    loading: false,
    error: '',
    items: [],
    hasMore: replyCount > 0,
    nextTime: -1,
    seen: new Set(),
    total: replyCount,
})

// 父组件按歌曲、队列位置和账号重新挂载，所有异步操作绑定本次评论区。
export function useCommentsPanel({ emit, target }) {
    const userStore = useUserStore()
    const playerStore = usePlayerStore()
    const isDj = target.type === 'dj'
    const requestCommentList = isDj ? getDjProgramCommentsNew : getMusicCommentsNew
    const requestCommentFloor = isDj ? getDjProgramCommentFloor : getMusicCommentFloor
    const commentsById = new Map()
    const latestIds = new Set()
    let disposed = false

    const comments = ref([])
    const hotComments = ref([])
    const loading = ref(false)
    const total = ref(0)
    const hasMore = ref(true)
    let nextCursor = '0'
    let pageNo = 1
    const newComment = ref('')
    const replyingTo = ref(null)
    const submitting = ref(false)
    const floorReplies = reactive(new Map())
    const commentsContainerRef = ref(null)
    const scrollCheckRafId = ref(null)
    const pendingRestoreScrollTop = ref(null)
    const likingCommentIds = new Set()
    const confirmedLikes = new Map()
    let fetchToken = 0

    const getDistanceToBottom = () => {
        const container = commentsContainerRef.value
        if (!container?.clientHeight) return Number.POSITIVE_INFINITY
        return container.scrollHeight - (container.scrollTop + container.clientHeight)
    }

    const cacheCurrentScrollPosition = () => {
        const container = commentsContainerRef.value
        if (container?.clientHeight) setCommentScrollPosition(target.key, container.scrollTop)
    }

    const restoreCommentsScrollIfNeeded = () => {
        if (pendingRestoreScrollTop.value === null) return

        const container = commentsContainerRef.value
        if (!container?.clientHeight) return

        const expectedScrollTop = pendingRestoreScrollTop.value
        container.scrollTop = expectedScrollTop

        // 如果当前位置已恢复到目标（或已没有更多可加载），结束恢复流程。
        const restored = Math.abs(container.scrollTop - expectedScrollTop) <= 2
        if (restored || !hasMore.value) {
            pendingRestoreScrollTop.value = null
        }

        cacheCurrentScrollPosition()
    }

    const shouldAutoLoadMore = () => {
        if (playerStore.widgetState || loading.value || !hasMore.value || pageNo === 1) return false
        return getDistanceToBottom() <= COMMENTS_PREFETCH_PX
    }

    const tryAutoLoadMore = () => {
        if (!shouldAutoLoadMore()) return
        fetchComments(false)
    }

    const handleCommentsScroll = () => {
        cacheCurrentScrollPosition()
        if (scrollCheckRafId.value !== null) return
        scrollCheckRafId.value = requestAnimationFrame(() => {
            scrollCheckRafId.value = null
            tryAutoLoadMore()
        })
    }

    const clearScrollCheckRaf = () => {
        if (scrollCheckRafId.value === null) return
        cancelAnimationFrame(scrollCheckRafId.value)
        scrollCheckRafId.value = null
    }

    const isInlineReplyVisible = (comment, section) =>
        replyingTo.value?.section === section && replyingTo.value.rootId === comment.commentId

    const getCommentReplyCount = comment => {
        return toPositiveInt(comment && comment.showFloorComment && comment.showFloorComment.replyCount)
    }

    const applyLike = (comment, liked) => {
        if (!comment || !!comment.liked === liked) return
        comment.liked = liked
        comment.likedCount = Math.max(0, (Number(comment.likedCount) || 0) + (liked ? 1 : -1))
    }

    // 同一评论可能同时出现在热门、最新和楼层中，共用对象以同步点赞状态。
    const appendComments = (list, incoming, seen) => {
        const previousLength = list.length
        for (const item of incoming) {
            if (!item?.commentId) continue
            const id = String(item.commentId)
            if (seen.has(id)) continue
            seen.add(id)
            let comment = commentsById.get(id)
            if (!comment) {
                comment = reactive(item)
                if (confirmedLikes.has(id)) applyLike(comment, confirmedLikes.get(id))
                commentsById.set(id, comment)
            } else if (!comment.showFloorComment && item.showFloorComment) {
                comment.showFloorComment = item.showFloorComment
            }
            list.push(comment)
        }
        return list.length > previousLength
    }

    // 按需创建楼层。加载下一页评论无需重建已有楼层或打断其请求。
    const getFloorState = comment => floorReplies.get(String(comment.commentId))

    const loadFloorReplies = async comment => {
        const state = getFloorState(comment)
        if (!state || state.loading || !state.hasMore) return
        state.loading = true
        state.error = ''
        try {
            const response = await requestCommentFloor({
                id: target.id,
                parentCommentId: comment.commentId,
                limit: FLOOR_REPLY_LIMIT,
                time: state.nextTime,
            })
            if (disposed || state !== getFloorState(comment)) return
            const data = response?.data
            if (response?.code !== 200 || !Array.isArray(data?.comments)) {
                state.error = '回复加载失败，点击重试'
                return
            }
            const added = appendComments(state.items, data.comments, state.seen)
            const totalCount = Number(data.totalCount)
            if (Number.isFinite(totalCount) && totalCount >= 0) state.total = Math.floor(totalCount)
            const time = Number(data.time)
            state.hasMore = !!data.hasMore && added && Number.isFinite(time) && time > 0 && time !== state.nextTime
                && (!state.total || state.items.length < state.total)
            state.nextTime = time
        } catch (error) {
            if (disposed || state !== getFloorState(comment)) return
            console.error('获取楼层回复失败:', error)
            state.error = '回复加载失败，点击重试'
        } finally {
            state.loading = false
        }
    }

    const toggleFloorReplies = comment => {
        const state = getFloorState(comment)
        if (state) {
            state.expanded = !state.expanded
            return
        }
        floorReplies.set(String(comment.commentId), createFloorState(getCommentReplyCount(comment)))
        return loadFloorReplies(comment)
    }

    const fetchComments = async (reset = false) => {
        if (disposed || (!reset && (loading.value || !hasMore.value))) return
        const token = ++fetchToken
        const cursor = reset ? '0' : nextCursor
        const page = reset ? 1 : pageNo
        const params = { id: target.id, pageSize: COMMENT_PAGE_SIZE, pageNo: page }
        loading.value = true
        try {
            const [latestResult, hotResult] = await Promise.allSettled([
                requestCommentList({ ...params, sortType: 3, cursor }),
                reset ? requestCommentList({ ...params, sortType: 2 }) : null,
            ])
            if (token !== fetchToken) return

            const latest = latestResult.value?.code === 200 ? latestResult.value : null
            const hot = hotResult.value?.code === 200 ? hotResult.value : null
            if (!latest && !hot) {
                noticeOpen('获取评论失败', 2)
                return
            }
            if (reset) {
                commentsById.clear()
                latestIds.clear()
                floorReplies.clear()
                comments.value = []
                hotComments.value = []
            }
            const added = appendComments(comments.value, latest?.comments || [], latestIds)
            if (hot) appendComments(hotComments.value, hot.comments, new Set())
            nextCursor = String(latest?.cursor || '')
            pageNo = page + 1
            hasMore.value = !!latest?.hasMore && added && !!nextCursor && nextCursor !== cursor

            const count = latest?.data?.totalCount ?? hot?.data?.totalCount
            if (count != null && Number.isFinite(Number(count))) {
                total.value = toPositiveInt(count)
                emit('total-change', { targetKey: target.key, total: total.value })
            }
        } finally {
            if (token === fetchToken) loading.value = false
        }

        await nextTick()
        if (token !== fetchToken) return
        restoreCommentsScrollIfNeeded()
        tryAutoLoadMore()
    }

    // 发送评论
    const submitComment = async () => {
        if (!newComment.value.trim() || submitting.value) return

        if (!userStore.user) {
            noticeOpen('请先登录', 2)
            return
        }

        submitting.value = true

        try {
            let response = null
            if (isDj) {
                response = await postDjProgramComment(target.id, newComment.value.trim(), replyingTo.value ? replyingTo.value.commentId : null)
            } else {
                const params = {
                    id: target.id,
                    content: newComment.value.trim(),
                }
                if (replyingTo.value) params.commentId = replyingTo.value.commentId
                response = await postMusicComment(params)
            }

            if (disposed) return
            if (response?.code === 200) {
                noticeOpen('评论发送成功', 2)
                newComment.value = ''
                replyingTo.value = null
                // 重新获取评论
                await fetchComments(true)
            } else {
                noticeOpen('评论发送失败', 2)
            }
        } catch (error) {
            if (disposed) return
            console.error('发送评论失败:', error)
            noticeOpen('评论发送失败', 2)
        } finally {
            submitting.value = false
        }
    }

    // 点赞评论
    const toggleLikeComment = async comment => {
        if (!userStore.user) {
            noticeOpen('请先登录', 2)
            return
        }

        const cid = comment?.commentId
        if (!cid) return
        const likeKey = String(cid)
        if (likingCommentIds.has(likeKey)) return
        likingCommentIds.add(likeKey)
        const liked = !comment.liked

        try {
            let response = null
            if (isDj) {
                response = await likeDjProgramComment(target.id, cid, liked)
            } else {
                response = await likeMusicComment({ id: target.id, cid, t: liked ? 1 : 0 })
            }

            if (disposed) return
            if (response?.code === 200) {
                // 发送评论会刷新列表，成功回执可能早于或晚于刷新结果。
                confirmedLikes.set(likeKey, liked)
                applyLike(commentsById.get(likeKey), liked)
            } else {
                noticeOpen('操作失败', 2)
            }
        } catch (error) {
            if (disposed) return
            console.error('点赞失败:', error)
            noticeOpen('操作失败', 2)
        } finally {
            likingCommentIds.delete(likeKey)
        }
    }

    // 回复评论
    const toggleReply = (comment, section, rootId = comment.commentId) => {
        if (submitting.value) return
        const current = replyingTo.value
        if (current?.section === section && current.rootId === rootId && current.commentId === comment.commentId) {
            cancelReply()
            return
        }
        replyingTo.value = { section, rootId, commentId: comment.commentId, user: comment.user }
        newComment.value = `@${getUserName(comment.user)} `
        nextTick(() => {
            const textarea = commentsContainerRef.value?.querySelector('.reply-textarea')
            if (textarea) {
                textarea.focus()
                textarea.setSelectionRange(textarea.value.length, textarea.value.length)
            }
        })
    }

    // 取消回复
    const cancelReply = () => {
        replyingTo.value = null
        newComment.value = ''
    }

    // 处理复制成功
    const handleCopySuccess = () => {
        noticeOpen('评论已复制到剪贴板', 1)
    }

    // 处理复制失败
    const handleCopyError = error => {
        noticeOpen('复制失败，请手动选择文字复制', 2)
        console.warn('复制评论失败:', error)
    }

    const formatTime = formatCommentTime

    // 播放器由 v-show 收起，隐藏时高度为零，不能据此判定已经滚到底部。
    const resumeComments = () => {
        if (disposed || playerStore.widgetState || loading.value) return
        if (pageNo === 1) return fetchComments(true)
        restoreCommentsScrollIfNeeded()
        tryAutoLoadMore()
    }
    watch(() => playerStore.widgetState, hidden => {
        if (!hidden) nextTick(resumeComments)
    })

    onMounted(() => {
        if (getLastCommentTargetKey() === target.key) {
            pendingRestoreScrollTop.value = getCommentScrollPosition(target.key) || null
        }
        setLastCommentTargetKey(target.key)
        resumeComments()
    })

    onBeforeUnmount(() => {
        disposed = true
        fetchToken += 1
        cacheCurrentScrollPosition()
        clearScrollCheckRaf()
    })

    return {
        userStore,
        comments,
        hotComments,
        loading,
        total,
        hasMore,
        newComment,
        replyingTo,
        submitting,
        commentsContainerRef,
        handleCommentsScroll,
        getUserName,
        getUserAvatar,
        isInlineReplyVisible,
        getCommentReplyCount,
        getFloorState,
        toggleFloorReplies,
        loadFloorReplies,
        submitComment,
        toggleLikeComment,
        toggleReply,
        cancelReply,
        handleCopySuccess,
        handleCopyError,
        formatTime,
    }
}
