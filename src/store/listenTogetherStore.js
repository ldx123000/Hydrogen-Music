import { computed, nextTick, reactive, ref } from 'vue'
import { defineStore } from 'pinia'
import { usePlayerStore } from './playerStore'
import { useUserStore } from './userStore'
import { togetherRequest } from '../api/listenTogether'
import { getSongDetail } from '../api/song'
import { createTogetherSession, createTogetherState, isTogetherSong, localPlayMode } from '../utils/listenTogether'

const MAX_SONG_CACHE_SIZE = 400
const PAUSE_SYNC_TIMEOUT_MS = 3000

export const useListenTogetherStore = defineStore('listenTogether', () => {
    const player = usePlayerStore()
    const user = useUserStore()
    const show = ref(false)
    const state = reactive(createTogetherState())
    const currentSong = computed(() => player.songList?.[player.currentIndex])
    const supported = computed(() => isTogetherSong(currentSong.value))
    const songCache = new Map()

    function cacheSong(key, song) {
        songCache.delete(key)
        songCache.set(key, song)
        while (songCache.size > MAX_SONG_CACHE_SIZE) {
            songCache.delete(songCache.keys().next().value)
        }
    }

    async function details(ids, active) {
        // 长队列可能比跨请求缓存大，已命中的歌曲要保留到本次同步完成。
        const songsById = new Map()
        const missing = new Set()
        for (const id of ids) {
            const key = String(id)
            const song = songCache.get(key)
            if (song) songsById.set(key, song)
            else missing.add(key)
        }
        if (missing.size && Array.isArray(player.songList)) {
            for (const song of player.songList) {
                if (!isTogetherSong(song)) continue
                const key = String(song.id)
                if (!missing.delete(key)) continue
                songsById.set(key, song)
                if (!missing.size) break
            }
        }
        const toFetch = [...missing]
        for (let offset = 0; offset < toFetch.length; offset += 200) {
            const result = await getSongDetail(toFetch.slice(offset, offset + 200))
            if (!active()) return
            if (result.code !== 200 || !Array.isArray(result.songs)) throw new Error('房间歌曲加载失败，请重试')
            for (const song of result.songs) {
                if (song?.id == null) continue
                const key = String(song.id)
                songsById.set(key, song)
                cacheSong(key, song)
            }
        }
        return songsById
    }

    async function applyRemoteQueue({ ids, randomIds, mode, command }, targetId, playerApi, active) {
        const desiredIds = ids === null ? (player.songList || []).filter(isTogetherSong).map(song => String(song.id)) : [...ids]
        // 只有远端指令可以补入列表外的曲目，不能把本地文件 ID 发到歌曲详情接口。
        if (command && !desiredIds.includes(targetId)) desiredIds.push(targetId)
        const songsById = await details(desiredIds, active)
        if (!active()) return
        const songs = desiredIds.map(id => songsById.get(id)).filter(Boolean)
        const target = songsById.get(targetId)
        if (command && !target) throw new Error('房间当前歌曲暂不可用，请稍后重试')
        if (ids !== null || (command && !player.songList?.some(song => String(song.id) === targetId))) {
            playerApi.addToList('together', songs, null, { persist: false })
            const index = songs.findIndex(song => String(song.id) === String(player.songId))
            if (index >= 0) player.currentIndex = index
            // Leaving personal FM restores its previous mode in a watcher.
            // Let that finish before applying the room's mode and shuffle order.
            await nextTick()
            if (!active()) return
        }
        if (player.playMode !== localPlayMode(mode)) playerApi.applyPlayMode(localPlayMode(mode))
        if (mode === 'RANDOM') {
            // 房间可能先下发展示列表，随机顺序稍后才补全。
            const order = new Set(randomIds)
            for (const id of desiredIds) order.add(id)
            player.shuffledList = Array.from(order, id => songsById.get(id)).filter(Boolean)
            player.shuffleIndex = Math.max(0, player.shuffledList.findIndex(song => String(song.id) === targetId))
        }
        if (command && (String(player.songId) !== targetId || !player.currentMusic)) {
            const index = mode === 'RANDOM' ? player.shuffleIndex : songs.indexOf(target)
            playerApi.addSong(target.id, index, false)
            return true
        }
        return false
    }

    async function applyRemote(payload, active) {
        const { ids, mode, command, position } = payload
        const targetId = command?.targetSongId != null ? String(command.targetSongId) : String(player.songId || '')
        const playerApi = await import('../utils/player')
        if (!active()) return

        // 同曲暂停和拖动已由播放器保存进度，无需重建或序列化整份队列。
        const sameTrack = ids === null && command && player.currentMusic && supported.value
            && String(player.songId) === targetId && String(currentSong.value.id) === targetId
            && player.playMode === localPlayMode(mode)
            && (mode !== 'RANDOM' || String(player.shuffledList?.[player.shuffleIndex]?.id) === targetId)
        const changed = !sameTrack && await applyRemoteQueue(payload, targetId, playerApi, active)
        if (!active()) return
        if (command) {
            // Audio loading is asynchronous. Apply the latest clock only after the new
            // track is loaded, never seek the old track or report intermediate pauses.
            const loadDeadline = Date.now() + 15000
            while (active() && String(player.songId) === targetId && player.currentMusic?.state?.() !== 'loaded') {
                if (Date.now() > loadDeadline) throw new Error('歌曲加载超时，可能没有播放权限；将自动重试')
                await new Promise(resolve => setTimeout(resolve, 100))
            }
            if (!active()) return
            if (String(player.songId) !== targetId) throw new Error('房间当前歌曲未能加载，请重新同步')
            // Howler resumes a playing HTML5 track asynchronously after a seek.
            // Finish pausing first so that resume cannot undo a remote pause.
            if (command.playStatus === 'PAUSE' && player.playing) {
                playerApi.pauseMusic()
                const pauseDeadline = Date.now() + PAUSE_SYNC_TIMEOUT_MS
                while (active() && player.playing && String(player.songId) === targetId) {
                    if (Date.now() > pauseDeadline) throw new Error('暂停歌曲超时，请重新同步')
                    await new Promise(resolve => setTimeout(resolve, 50))
                }
                if (!active()) return
                if (String(player.songId) !== targetId) throw new Error('房间当前歌曲已变化，请重新同步')
            }
            const desiredPosition = Math.min(position(), Math.max(0, (Number(player.time) || Infinity) - 0.25))
            if (changed || Math.abs(player.progress - desiredPosition) > 1.5 || command.commandType === 'PROGRESS') {
                playerApi.changeProgress(desiredPosition)
            }
            if (command.playStatus === 'PLAY' && !player.playing) playerApi.startMusic()
        }
        await nextTick()
        if (!sameTrack && active()) playerApi.savePlaylist()
    }

    const session = createTogetherSession({
        state,
        api: togetherRequest,
        userId: () => user.localOnlyMode ? null : user.user?.userId,
        playback: () => ({
            song: currentSong.value,
            songs: player.songList,
            shuffledSongs: player.shuffledList,
            playMode: player.playMode,
            playing: player.playing,
            progress: player.progress,
            ready: player.currentMusic?.state?.() === 'loaded',
        }),
        applyRemote,
    })
    function open() { show.value = true }
    function reset() {
        player.togetherRoomActive = false
        session.reset()
        songCache.clear()
    }
    return { show, state, supported, open, ...session, reset }
})
