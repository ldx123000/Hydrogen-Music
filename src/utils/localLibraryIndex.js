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

    function group(map, name, kind, song) {
        let entry = map.get(name)
        if (!entry) {
            // 分组按名称建立，增删首曲不应改变正在查看的分类。
            entry = { id: kind + ':' + name, type: kind, name, songs: [] }
            map.set(name, entry)
        }
        // 同一首歌可能多次列出相同的歌手。
        if (entry.songs.at(-1) !== song) entry.songs.push(song)
    }

    function visit(folder) {
        const songs = []
        if (!folder || typeof folder !== 'object') return songs
        const children = Array.isArray(folder.children) ? folder.children : []
        for (const child of children) {
            if (!child || typeof child !== 'object') continue
            // Android 的歌曲节点也有空 children，只有目录需要递归。
            if (child.type === 'folder' || child.children?.length) {
                for (const song of visit(child)) songs.push(song)
                continue
            }
            songs.push(child)
            songSearchById[child.id] = buildLocalSongSearchText(child)
            if (type === 'downloaded') continue

            for (const name of artistNames(child.common?.artists)) {
                group(artists, name, 'artist', child)
            }
            group(albums, String(child.common?.album || '').trim() || '其他', 'album', child)
        }
        const entry = { name: folder.name, dirPath: folder.dirPath, songs }
        if (folder.dirPath) foldersByName[folder.dirPath] = entry
        if (folder.name && !foldersByName[folder.name]) foldersByName[folder.name] = entry
        return songs
    }

    const roots = Array.isArray(metadata) ? metadata : (metadata ? [metadata] : [])
    for (const root of roots) visit(root)
    const lookupIndex = { foldersByName, songSearchById }
    if (type === 'downloaded') return { lookupIndex }

    const classify = { artists: [...artists.values()], albums: [...albums.values()] }
    lookupIndex.artistsById = Object.fromEntries(classify.artists.map(entry => [entry.id, entry]))
    lookupIndex.albumsById = Object.fromEntries(classify.albums.map(entry => [entry.id, entry]))
    return { lookupIndex, classify }
}
