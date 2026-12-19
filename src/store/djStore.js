import { computed, ref, watch } from 'vue'
import { defineStore } from 'pinia'
import { getDjDetail, subDj } from '../api/dj'
import { getIndexedSong } from '../utils/songList'
import { noticeOpen } from '../utils/dialog'
import { scheduleCacheInvalidationWindow } from '../utils/cacheInvalidation'
import { usePlayerStore } from './playerStore'
import { useUserStore } from './userStore'

// 小播放器和详情页共用当前节目的订阅状态。混合队列中，列表类型不代表当前曲目。
export const useDjStore = defineStore('djStore', () => {
    const player = usePlayerStore()
    const user = useUserStore()
    const track = computed(() => getIndexedSong(player.songList, player.currentIndex))
    const programId = computed(() => track.value?.programId || track.value?.programID || track.value?.programid)
    const isDjMode = computed(() => track.value?.type === 'dj' || !!programId.value)
    const djRid = computed(() => {
        if (!isDjMode.value) return null
        return track.value.radioId || (player.listInfo?.type === 'dj' ? player.listInfo.id : null)
    })
    const djSubed = ref(false)
    const subscriptionChange = ref(null)
    let version = 0
    let updating = false

    watch([djRid, () => user.user?.userId], async ([rid, userId]) => {
        const token = ++version
        updating = false
        djSubed.value = false
        if (!rid || !userId) return
        try {
            const result = await getDjDetail(rid)
            if (token !== version || result?.code !== 200) return
            const detail = result.data || result.djRadio || result
            djSubed.value = !!detail.subed
        } catch (error) {
            if (token === version) console.warn('获取电台订阅状态失败:', error)
        }
    }, { immediate: true })

    async function toggleDjSub(subscribe) {
        const rid = djRid.value
        if (!rid || !user.user?.userId || updating) return
        const token = ++version
        updating = true
        try {
            const result = await subDj(rid, subscribe)
            if (token !== version) return
            if (result?.code !== 200) {
                noticeOpen(result?.message || result?.msg || '电台订阅操作失败', 2)
                return
            }
            djSubed.value = subscribe
            scheduleCacheInvalidationWindow('dj', ['/dj/detail', '/dj/sublist'])
            subscriptionChange.value = { rid, subscribe }
        } catch (error) {
            if (token === version) console.error('电台订阅操作失败:', error)
        } finally {
            if (token === version) updating = false
        }
    }

    return { programId, isDjMode, djRid, djSubed, subscriptionChange, toggleDjSub }
})
