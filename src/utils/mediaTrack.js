import { getIndexedSong, getIndexedSongOrFirst } from './songList'
import { getSongCoverUrl, withCoverParam } from './coverBackdrop'

export function getCurrentTrack(storeRefs) {
  const { songList, currentIndex, playMode, shuffledList, shuffleIndex, songId } = storeRefs
  const isShuffleMode = Number(playMode.value) === 3
  const activeList = isShuffleMode && Array.isArray(shuffledList.value) && shuffledList.value.length > 0
    ? shuffledList.value
    : songList.value
  const activeIndex = isShuffleMode ? shuffleIndex.value : currentIndex.value
  const indexedTrack = getIndexedSong(activeList, activeIndex)
  if (indexedTrack) return indexedTrack

  const targetId = songId.value === undefined || songId.value === null ? '' : String(songId.value)
  if (targetId && Array.isArray(activeList)) {
    const matchedTrack = activeList.find(track => track && String(track.id) === targetId)
    if (matchedTrack) return matchedTrack
  }

  return getIndexedSongOrFirst(songList.value, currentIndex.value)
}

export function getArtworkForTrack(track, localBase64) {
  const arts = []
  if (track.type === 'local' && localBase64) {
    arts.push({ src: localBase64 })
  }
  const cover = getSongCoverUrl(track) || null
  if (cover) {
    // Use a single stable size to avoid artwork swaps in OS UI
    arts.push({ src: withCoverParam(cover, 256) })
  }
  return arts
}

export function getArtistsForTrack(track) {
  if (Array.isArray(track?.ar)) {
    const artists = track.ar.map(a => a && a.name).filter(Boolean)
    if (artists.length > 0) return artists
  }
  if (Array.isArray(track?.artists)) {
    const artists = track.artists.map(a => typeof a === 'string' ? a : a?.name).filter(Boolean)
    if (artists.length > 0) return artists
  }
  if (track?.artist) return String(track.artist).split(/\s*[,/、]\s*/).filter(Boolean)
  return []
}
