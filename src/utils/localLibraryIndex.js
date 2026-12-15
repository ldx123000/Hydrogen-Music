import { buildLocalSongSearchText } from './songFilter'

function artistNames(artists) {
    if (!Array.isArray(artists) || artists.length === 0) return ['其他']
    if (artists.length === 1 && typeof artists[0] === 'string' && artists[0].includes(',')) {
        const names = artists[0].split(',').map(name => name.trim()).filter(Boolean)
        if (names.length) return names
    }
    return artists.map(name => String(name || '').trim()).filter(Boolean)
}

// 同一首歌只保留一个对象，目录、歌手和专辑索引只持有引用。
export function buildLocalLibraryIndex(type, metadata) {
    const foldersByName = Object.create(null)
    const songSearchById = Object.create(null)
    const artists = new Map()
    const albums = new Map()

    function group(map, name, id, kind, song) {
        if (!map.has(name)) map.set(name, { id, type: kind, name, songs: [] })
        map.get(name).songs.push(song)
    }

    function visit(folder) {
        const songs = []
        for (const child of folder.children) {
            // Android 的歌曲节点也有空 children，只有目录需要递归。
            if (child.type === 'folder' || child.children?.length) {
                for (const song of visit(child)) songs.push(song)
                continue
            }
            songs.push(child)
            songSearchById[child.id] = buildLocalSongSearchText(child)
            if (type === 'downloaded') continue

            // 同一份曲库缓存重建索引时，使用分组内第一首歌的 ID 保持路由稳定。
            artistNames(child.common.artists).forEach((name, index) => {
                group(artists, name, child.id + '-' + index, 'artist', child)
            })
            group(albums, String(child.common.album || '').trim() || '其他', child.id, 'album', child)
        }
        const entry = { name: folder.name, dirPath: folder.dirPath, songs }
        if (folder.dirPath) foldersByName[folder.dirPath] = entry
        if (folder.name && !foldersByName[folder.name]) foldersByName[folder.name] = entry
        return songs
    }

    for (const root of Array.isArray(metadata) ? metadata : [metadata]) visit(root)
    const lookupIndex = { foldersByName, songSearchById }
    if (type === 'downloaded') return { lookupIndex }

    const classify = { artists: [...artists.values()], albums: [...albums.values()] }
    lookupIndex.artistsById = Object.fromEntries(classify.artists.map(entry => [entry.id, entry]))
    lookupIndex.albumsById = Object.fromEntries(classify.albums.map(entry => [entry.id, entry]))
    return { lookupIndex, classify }
}
