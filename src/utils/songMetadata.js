import { getSongCoverUrl, normalizeCoverUrl } from './coverBackdrop'

const QUALITY_FIELDS = ['l', 'm', 'h', 'sq', 'hr']

function assignIfMissing(target, key, value) {
    if (target[key] != null && target[key] !== '') return
    if (value == null || value === '') return
    target[key] = value
}

function assignArrayIfMissing(target, key, value) {
    if (Array.isArray(target[key]) && target[key].length > 0) return
    if (!Array.isArray(value) || value.length === 0) return
    target[key] = value
}

function mergeAlbumMetadata(targetAlbum, sourceAlbum) {
    if (!sourceAlbum || typeof sourceAlbum !== 'object') return targetAlbum || null
    const nextAlbum = targetAlbum && typeof targetAlbum === 'object' ? targetAlbum : {}
    assignIfMissing(nextAlbum, 'id', sourceAlbum.id)
    assignIfMissing(nextAlbum, 'name', sourceAlbum.name)
    if (sourceAlbum.picUrl) nextAlbum.picUrl = normalizeCoverUrl(sourceAlbum.picUrl)
    if (sourceAlbum.blurPicUrl) nextAlbum.blurPicUrl = normalizeCoverUrl(sourceAlbum.blurPicUrl)
    return nextAlbum
}

export function mergeSongMetadata(song, detail, { includeQuality = false } = {}) {
    if (!song || typeof song !== 'object' || !detail || typeof detail !== 'object') return

    assignIfMissing(song, 'name', detail.name)
    assignIfMissing(song, 'dt', detail.dt)
    assignIfMissing(song, 'duration', detail.dt || detail.duration)
    const detailCoverUrl = getSongCoverUrl(detail)
    if (detailCoverUrl) song.coverUrl = detailCoverUrl
    if (detail.blurPicUrl) song.blurPicUrl = normalizeCoverUrl(detail.blurPicUrl)
    if (detail.img1v1Url) song.img1v1Url = normalizeCoverUrl(detail.img1v1Url)
    assignArrayIfMissing(song, 'ar', detail.ar)
    assignArrayIfMissing(song, 'tns', detail.tns)
    assignArrayIfMissing(song, 'transNames', detail.transNames)

    const detailAlbum = detail.al || detail.album
    const mergedAl = mergeAlbumMetadata(song.al, detailAlbum)
    if (mergedAl) song.al = mergedAl
    const mergedAlbum = mergeAlbumMetadata(song.album, detailAlbum)
    if (mergedAlbum) {
        song.album = mergedAlbum
    } else if (!song.album && mergedAl) {
        song.album = mergedAl
    }

    if (includeQuality) QUALITY_FIELDS.forEach(levelKey => {
        assignIfMissing(song, levelKey, detail[levelKey])
    })
}
