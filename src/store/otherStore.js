import { markRaw } from 'vue'
import { defineStore } from 'pinia'
import { getMVDetail, getMVUrl } from '../api/mv'
import { search } from '../api/other'
import { getSongDetail } from '../api/song'
import { getSongIdFromLink } from '../utils/songLink'
import { mapSongsPlayableStatus } from '../utils/songStatus'

const SEARCH_GROUPS = [
    { type: 1, field: 'songs', key: 'searchSongs' },
    { type: 10, field: 'albums', key: 'searchAlbums' },
    { type: 100, field: 'artists', key: 'searchArtists', limit: 10 },
    { type: 1000, field: 'playlists', key: 'searchPlaylists', limit: 10 },
    { type: 1004, field: 'mvs', key: 'searchMvs', limit: 10 },
]

const MENU_TREES = Object.freeze({
    tree1: markRaw([
        { id: 1, name: '播放' },
        { id: 2, name: '下一首播放' },
        { id: 3, name: '下载' },
        { id: 11, name: '显示专辑' },
        { id: 12, name: '复制歌曲链接' },
        { id: 4, name: '添加到歌单' },
        { id: 5, name: '从歌单中删除' },
    ]),
    tree2: markRaw([
        { id: 1, name: '播放' },
        { id: 2, name: '下一首播放' },
        { id: 3, name: '下载' },
        { id: 11, name: '显示专辑' },
        { id: 12, name: '复制歌曲链接' },
        { id: 4, name: '添加到歌单' },
    ]),
    tree3: markRaw([
        { id: 6, name: '新建歌单' },
        { id: 7, name: '删除此歌单' },
    ]),
    tree4: markRaw([
        { id: 8, name: '播放' },
        { id: 9, name: '下一首播放' },
        { id: 10, name: '打开本地文件夹' },
    ]),
    tree5: markRaw([
        { id: 1, name: '播放' },
        { id: 2, name: '下一首播放' },
        { id: 3, name: '下载' },
        { id: 11, name: '显示专辑' },
    ]),
    tree6: markRaw([
        { id: 10, name: '打开文件夹' },
    ]),
})

let noticeTimer1 = null
let noticeTimer2 = null
let mvRequestToken = 0
let searchRequestToken = 0

export const useOtherStore = defineStore('otherStore', {
    state: () => ({
        contextMenuShow: false,
        contextMenuPosition: { x: 0, y: 0 },
        menuTree: null,
        tree1: MENU_TREES.tree1,
        tree2: MENU_TREES.tree2,
        tree3: MENU_TREES.tree3,
        tree4: MENU_TREES.tree4,
        tree5: MENU_TREES.tree5,
        tree6: MENU_TREES.tree6,
        selectedPlaylist: null,
        selectedItem: null,
        addPlaylistShow: false,
        dialogShow: false,
        dialogHeader: null,
        dialogText: null,
        noticeShow: false,
        noticeText: null,
        niticeOutAnimation: false,
        videoPlayerShow: false,
        player: null,
        videoIsBlur: false,
        currentVideoId: null,
        videoIsFull: false,
        searchKeyword: null,
        searchResult: {},
        failedSearchTypes: [],
        toUpdate: false,
        newVersion: null,
    }),
    actions: {
        openNotice(text, duration = 2) {
            const safeDurationSec = Number.isFinite(Number(duration)) && Number(duration) > 0 ? Number(duration) : 2
            this.niticeOutAnimation = false
            clearTimeout(noticeTimer1)
            clearTimeout(noticeTimer2)
            this.noticeShow = true
            this.noticeText = text

            noticeTimer1 = setTimeout(() => {
                this.niticeOutAnimation = true
                noticeTimer1 = null
                noticeTimer2 = setTimeout(() => {
                    this.noticeShow = false
                    this.niticeOutAnimation = false
                    noticeTimer2 = null
                }, 300)
            }, safeDurationSec * 1000)
        },
        resetAccountState() {
            this.cancelMvRequest()
            this.videoPlayerShow = false
            this.currentVideoId = null
            this.videoIsBlur = false
            this.videoIsFull = false
            searchRequestToken += 1
            this.searchKeyword = null
            this.searchResult = {}
            this.failedSearchTypes = []
            this.addPlaylistShow = false
            this.contextMenuShow = false
        },
        cancelMvRequest() {
            mvRequestToken += 1
        },
        async waitForPlayerReady(token, timeoutMs = 3000, intervalMs = 80) {
            const start = Date.now()
            while (Date.now() - start < timeoutMs) {
                if (token !== mvRequestToken || !this.videoPlayerShow) return null
                if (this.player) return this.player
                await new Promise(resolve => setTimeout(resolve, intervalMs))
            }
            return null
        },
        async getMvData(id) {
            const mvId = Number(id)
            if (!Number.isFinite(mvId) || mvId <= 0) {
                this.openNotice('MV 加载失败，请稍后重试', 2)
                return false
            }

            const token = ++mvRequestToken
            this.videoPlayerShow = true
            this.currentVideoId = mvId

            const fail = (message) => {
                if (token !== mvRequestToken) return false
                this.videoPlayerShow = false
                this.currentVideoId = null
                this.openNotice(message, 2)
                return false
            }

            try {
                const detail = await getMVDetail(mvId)
                if (token !== mvRequestToken || !this.videoPlayerShow) return false
                const mv = detail?.data || null
                const brs = Array.isArray(mv?.brs) ? mv.brs : []

                if (!mv || brs.length === 0) return fail('MV 资源不可用')

                const sortedBrs = [...new Set(brs
                    .map(item => Number(item?.br))
                    .filter(br => Number.isFinite(br) && br > 0)
                )].sort((a, b) => b - a)

                if (sortedBrs.length === 0) return fail('MV 资源不可用')

                const urlResults = await Promise.all(
                    sortedBrs.map(br => getMVUrl(mvId, br).catch(() => null))
                )
                if (token !== mvRequestToken || !this.videoPlayerShow) return false

                const sourceMap = new Map()
                for (const res of urlResults) {
                    const src = res?.data?.url || ''
                    const size = Number(res?.data?.r)
                    if (!src || !Number.isFinite(size) || size <= 0) continue
                    if (!sourceMap.has(size)) {
                        sourceMap.set(size, {
                            src,
                            type: 'video/mp4',
                            size,
                        })
                    }
                }

                const sources = Array.from(sourceMap.values()).sort((a, b) => b.size - a.size)
                if (sources.length === 0) return fail('MV 资源不可用')

                const player = await this.waitForPlayerReady(token)
                if (token !== mvRequestToken || !this.videoPlayerShow) return false
                if (!player) return fail('MV 加载失败，请稍后重试')

                const speed = player.config?.speed?.selected
                player.source = {
                    type: 'video',
                    title: mv?.name || `MV ${mvId}`,
                    sources,
                    poster: mv?.cover || '',
                }
                // Plyr 初始化画质时会把新媒体元素的默认倍速写回，等它完成后恢复用户选择。
                if (speed && speed !== 1) {
                    player.once('loadedmetadata', () => {
                        if (token === mvRequestToken && this.player === player) player.speed = speed
                    })
                }

                return true
            } catch (_) {
                return fail('MV 加载失败，请稍后重试')
            }
        },
        async getSearchInfo(keywords, retry = false) {
            // 重试只补发失败的分类，保留同一关键词下已返回和仍在加载的结果。
            retry = retry && keywords === this.searchKeyword
            const failed = this.failedSearchTypes
            if (retry && !failed.length) return
            const requestToken = retry ? searchRequestToken : ++searchRequestToken
            this.failedSearchTypes = []
            if (!retry) {
                this.searchKeyword = keywords
                this.searchResult = Object.fromEntries(SEARCH_GROUPS.map(({ key }) => [key, []]))
            }
            if (typeof keywords !== 'string' || !keywords.trim()) return
            const songId = getSongIdFromLink(keywords)
            if (songId) {
                try {
                    const result = await getSongDetail(songId)
                    if (searchRequestToken !== requestToken) return

                    if (result?.code != null && result.code !== 200) throw new Error(result.message || '歌曲详情请求失败')
                    const songs = (mapSongsPlayableStatus(result.songs || [], result.privileges || []) || []).map(markRaw)
                    this.searchResult.searchSongs = songs
                    if (songs.length === 0) this.openNotice('未找到该歌曲', 2)
                } catch (error) {
                    if (searchRequestToken !== requestToken) return
                    this.failedSearchTypes.push(1)
                    console.error('获取歌曲详情失败:', error)
                    this.openNotice('获取歌曲失败，请稍后重试', 2)
                }
                return
            }

            const groups = retry ? SEARCH_GROUPS.filter(group => failed.includes(group.type)) : SEARCH_GROUPS
            await Promise.all(groups.map(async ({ type, field, key, limit }) => {
                const params = { keywords, type }
                if (limit) params.limit = limit
                try {
                    const data = await search(params)
                    if (requestToken !== searchRequestToken) return
                    if (!data?.result || (data.code != null && data.code !== 200)) {
                        this.failedSearchTypes.push(type)
                        return
                    }
                    const items = data.result[field] || []
                    this.searchResult[key] = (field === 'songs' ? mapSongsPlayableStatus(items) : items).map(markRaw)
                } catch (error) {
                    if (requestToken !== searchRequestToken) return
                    this.failedSearchTypes.push(type)
                    console.warn('搜索分类请求失败:', field, error)
                }
            }))
        },
    },
})
