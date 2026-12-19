export function getRandomInt(min, max) {
    return Math.floor(Math.random() * (max - min + 1) + min)
}

// 同一首歌可能出现多次，优先按行匹配。
export function findQueueIndex(list, song) {
    if (!list?.length || !song) return -1
    const index = list.indexOf(song)
    if (index >= 0) return index
    const id = String(song.id)
    return list.findIndex(item => String(item.id) === id)
}

export function createShuffledList(songList, {
    isPlayAll = false,
    currentSong = null,
    avoidFirstSongId = null,
    randomInt = getRandomInt,
} = {}) {
    const shuffledSongs = songList.slice()

    for (let i = 0; i < shuffledSongs.length; i++) {
        const j = randomInt(0, i)
        const t = shuffledSongs[i]
        shuffledSongs[i] = shuffledSongs[j]
        shuffledSongs[j] = t
    }

    if (!isPlayAll && currentSong) {
        const currentSongIndex = findQueueIndex(shuffledSongs, currentSong)
        if (currentSongIndex >= 0) shuffledSongs.splice(currentSongIndex, 1)
        shuffledSongs.unshift(currentSong)
    }

    if (avoidFirstSongId != null && shuffledSongs.length > 1 && String(shuffledSongs[0]?.id ?? '') === String(avoidFirstSongId)) {
        const nextSongIndex = shuffledSongs.findIndex(song => String(song?.id ?? '') !== String(avoidFirstSongId))
        if (nextSongIndex < 0) return shuffledSongs
        const firstSong = shuffledSongs[0]
        shuffledSongs[0] = shuffledSongs[nextSongIndex]
        shuffledSongs[nextSongIndex] = firstSong
    }

    return shuffledSongs
}

export function createNextShuffledCycle(songList, previousShuffledList, {
    currentSongId = null,
    randomInt = getRandomInt,
} = {}) {
    const nextCycle = createShuffledList(songList, {
        isPlayAll: true,
        avoidFirstSongId: currentSongId,
        randomInt,
    })
    const previousCycle = Array.isArray(previousShuffledList) ? previousShuffledList : []
    const repeatsPreviousOrder = nextCycle.length > 2
        && nextCycle.every((song, index) => String(song?.id ?? '') === String(previousCycle[index]?.id ?? ''))
    if (repeatsPreviousOrder) {
        const lastIndex = nextCycle.length - 1
        const previousSong = nextCycle[lastIndex - 1]
        nextCycle[lastIndex - 1] = nextCycle[lastIndex]
        nextCycle[lastIndex] = previousSong
    }

    return nextCycle
}

// 校验随机顺序的同时复用原队列的歌曲对象，避免重启后两份队列丢失行对应关系。
export function restoreShuffledList(songs, saved, currentIndex, shuffleIndex) {
    if (songs.length !== saved.length) return null
    const remaining = new Map()
    const restored = new Array(saved.length)
    for (let i = 0; i < songs.length; i++) {
        if (i === currentIndex) continue
        const song = songs[i]
        const id = String(song.id)
        const prior = remaining.get(id)
        if (Array.isArray(prior)) prior.push(song)
        else remaining.set(id, prior ? [prior, song] : song)
    }
    for (let i = 0; i < saved.length; i++) {
        if (i === shuffleIndex) {
            restored[i] = songs[currentIndex]
            continue
        }
        const id = String(saved[i].id)
        const match = remaining.get(id)
        if (!match) return null
        if (Array.isArray(match)) {
            const { name, url, hmCloudId } = saved[i]
            const index = Math.max(0, match.findIndex(song => hmCloudId
                ? String(song.hmCloudId) === String(hmCloudId)
                : song.name === name && song.url === url))
            restored[i] = match[index]
            match[index] = match[match.length - 1]
            match.pop()
            if (!match.length) remaining.delete(id)
        } else {
            restored[i] = match
            remaining.delete(id)
        }
    }
    return restored
}
