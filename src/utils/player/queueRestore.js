import { normalizeQueueSongs } from './queueSong'
import { createShuffledList, findQueueIndex, restoreShuffledList } from './queue'

function restoredIndex(value) {
    const index = Number(value)
    return Number.isFinite(index) && index >= 0 ? Math.floor(index) : -1
}

export function normalizePlaybackSnapshot(snapshot) {
    const songList = normalizeQueueSongs(snapshot?.songList)
    if (!songList.length) return null

    const progress = Number(snapshot.progress)
    const time = Number(snapshot.time)
    return {
        songList,
        shuffledList: normalizeQueueSongs(snapshot.shuffledList),
        progress: Number.isFinite(progress) && progress >= 0 ? progress : 0,
        time: Number.isFinite(time) ? time : 0,
        songId: snapshot.songId ?? null,
        currentIndex: restoredIndex(snapshot.currentIndex),
        shuffleIndex: restoredIndex(snapshot.shuffleIndex),
        listInfo: snapshot.listInfo ? { ...snapshot.listInfo } : null,
    }
}

// 同一首歌可以出现多次。先核对保存的位置，列表变动时再按 ID 查找。
function findSavedIndex(list, id, index) {
    if (!id) return -1
    if (list[index] && String(list[index].id) === id) return index
    return list.findIndex(song => String(song.id) === id)
}

// 优先按 ID 恢复。原曲被移除或被离线模式过滤后，不能把它的进度套在另一首歌上。
export function restoreQueue(snapshot, { localOnly, playMode, currentIndex, shuffleIndex }) {
    const filter = list => localOnly ? list.filter(song => song.type === 'local') : list
    const songList = filter(snapshot?.songList || [])
    let shuffledList = filter(snapshot?.shuffledList || [])
    const id = String(snapshot?.songId ?? '')
    const savedRow = snapshot?.songList?.[snapshot.currentIndex]
    const savedIndex = localOnly && savedRow ? songList.indexOf(savedRow) : snapshot?.currentIndex
    const index = findSavedIndex(songList, id, savedIndex)
    const selectedIndex = [index, snapshot?.currentIndex, restoredIndex(currentIndex)].find(i => songList[i]) ?? 0
    const song = songList[selectedIndex]
    let selectedShuffleIndex = 0
    if (playMode == 3 && song) {
        const original = snapshot.shuffleIndex >= 0 ? snapshot.shuffleIndex : restoredIndex(shuffleIndex)
        const saved = localOnly ? shuffledList.indexOf(snapshot.shuffledList?.[original]) : original
        const position = String(shuffledList[saved]?.id) === String(song.id) ? saved : findQueueIndex(shuffledList, song)
        const restored = position >= 0 && restoreShuffledList(songList, shuffledList, selectedIndex, position)
        if (restored) {
            shuffledList = restored
            selectedShuffleIndex = position
        } else {
            shuffledList = createShuffledList(songList, { currentSong: song })
        }
    }
    return {
        songList: songList.length ? songList : null,
        shuffledList,
        currentIndex: selectedIndex,
        shuffleIndex: selectedShuffleIndex,
        song,
        progress: song && (!id || index >= 0) ? snapshot.progress : 0,
    }
}

export function restoreStoredQueue(list, settings) {
    let online = normalizePlaybackSnapshot(list.onlinePlaybackSnapshot)
    const current = !settings.localOnly && online ? online : normalizePlaybackSnapshot(list)
    if (settings.localOnly && !online && current?.songList.some(song => song.type !== 'local')) {
        online = { ...current, shuffleIndex: current.shuffleIndex >= 0 ? current.shuffleIndex : settings.shuffleIndex, listInfo: settings.listInfo }
    }
    const queue = restoreQueue(current, settings)
    return {
        ...queue,
        online,
        listInfo: settings.localOnly
            ? (queue.songList ? { id: 'local', type: 'localFiles' } : null)
            : (online ? online.listInfo : settings.listInfo),
    }
}
