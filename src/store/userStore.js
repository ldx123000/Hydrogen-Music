import { defineStore } from 'pinia'
import { withSongLiked } from '../utils/favoritePlaylist'

export const useUserStore = defineStore('userStore', {
    state: () => ({
        user: null,
        likelist: null,
        pendingLikeEdits: [],
        favoritePlaylistId: null,
        favoritePlaylistName: null,
        appOptionShow: false,
        biliUser: null,
        homePage: true,
        cloudDiskPage: true,
        personalFMPage: true,
        sirenPage: false,
        localOnlyMode: false,
    }),
    getters: {
        // Cached Set for O(1) liked checks in templates & playback controls.
        likelistSet(state) {
            const set = new Set()
            if (Array.isArray(state.likelist)) {
                for (const id of state.likelist) set.add(String(id))
            }
            for (const { id, like } of state.pendingLikeEdits) {
                if (like) set.add(String(id))
                else set.delete(String(id))
            }
            return set
        },
    },
    actions: {
        updateUser(userinfo) {
            // 进行中的歌单编辑用账号对象区分会话。同一账号刷新资料时保留引用。
            if (userinfo?.userId && this.user?.userId === userinfo.userId) {
                for (const key of Object.keys(this.user)) {
                    if (!Object.hasOwn(userinfo, key)) delete this.user[key]
                }
                Object.assign(this.user, userinfo)
                return
            }
            this.resetAccountState()
            this.user = userinfo
        },
        resetAccountState() {
            this.user = null
            this.likelist = null
            this.pendingLikeEdits = []
            this.favoritePlaylistId = null
            this.favoritePlaylistName = null
            this.appOptionShow = false
        },
        clearBiliAccountState() {
            this.biliUser = null
        },
        updateLikelist(likelist) {
            let ids = Array.isArray(likelist) ? likelist : []
            for (const { id, like } of this.pendingLikeEdits) ids = withSongLiked(ids, id, like)
            this.pendingLikeEdits = []
            this.likelist = ids
        },
        setSongLiked(id, like) {
            // 冷启动可能先完成歌单编辑，等首份喜欢列表到达后再合并。
            if (!this.likelist) this.pendingLikeEdits.push({ id, like })
            else this.likelist = withSongLiked(this.likelist, id, like)
        },
        updateFavoritePlaylistMeta(playlist = null) {
            this.favoritePlaylistId = playlist?.id ?? null
            this.favoritePlaylistName = playlist?.name ?? null
        },
    },
    persistFields: [
        'user',
        'biliUser',
        'homePage',
        'cloudDiskPage',
        'personalFMPage',
        'sirenPage',
        'localOnlyMode',
        'favoritePlaylistId',
        'favoritePlaylistName',
    ],
})
