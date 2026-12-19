import { markRaw } from 'vue'
import { defineStore } from 'pinia'
import { noticeOpen } from '../utils/dialog'

const createLookupIndexState = () => markRaw({
    localFoldersByName: {},
    downloadedFoldersByName: {},
    albumsById: {},
    artistsById: {},
    songSearchByScope: {
        local: {},
        downloaded: {},
    },
})

function normalizeDownloadSong(song) {
    if (!song || typeof song !== 'object') return null
    const compact = {
        id: song.id,
        name: song.name || '',
    }
    for (const key of [
        'source', 'sourceId', 'cid', 'coverUrl', 'streamUrl', 'sourceUrl', 'lyricUrl',
        'playable', 'reason', 'fee', 'dt', 'duration', 'hmCloudDisk', 'hmCloudId',
        'hmCloudFileName', 'hmCloudSongName', 'pc',
    ]) {
        if (song[key] !== undefined && song[key] !== null && song[key] !== '') {
            compact[key] = song[key]
        }
    }
    if (Array.isArray(song.ar) && song.ar.length) {
        compact.ar = song.ar.map(artist => (typeof artist === 'string' ? { name: artist } : { id: artist?.id, name: artist?.name || '' }))
    }
    if (Array.isArray(song.artists) && song.artists.length) {
        compact.artists = song.artists.map(artist => (typeof artist === 'string' ? artist : { id: artist?.id, name: artist?.name || '' }))
    }
    if (song.al && typeof song.al === 'object') {
        compact.al = {
            ...(song.al.id != null ? { id: song.al.id } : {}),
            ...(song.al.name ? { name: song.al.name } : {}),
            ...(song.al.picUrl ? { picUrl: song.al.picUrl } : {}),
        }
    }
    if (song.album) {
        compact.album = typeof song.album === 'string'
            ? song.album
            : {
                ...(song.album.id != null ? { id: song.album.id } : {}),
                ...(song.album.name ? { name: song.album.name } : {}),
                ...(song.album.title ? { title: song.album.title } : {}),
                ...(song.album.picUrl ? { picUrl: song.album.picUrl } : {}),
            }
    }
    if (Array.isArray(song.tns) && song.tns.length) compact.tns = song.tns.slice()
    if (Array.isArray(song.transNames) && song.transNames.length) compact.transNames = song.transNames.slice()
    if (song.privilege && typeof song.privilege === 'object') {
        compact.privilege = {
            ...(song.privilege.fee != null ? { fee: song.privilege.fee } : {}),
            ...(song.privilege.st != null ? { st: song.privilege.st } : {}),
            ...(song.privilege.cs != null ? { cs: song.privilege.cs } : {}),
        }
    }
    if (song.noCopyrightRcmd && typeof song.noCopyrightRcmd === 'object') {
        compact.noCopyrightRcmd = {
            ...(song.noCopyrightRcmd.songId != null ? { songId: song.noCopyrightRcmd.songId } : {}),
            ...(song.noCopyrightRcmd.type != null ? { type: song.noCopyrightRcmd.type } : {}),
            ...(song.noCopyrightRcmd.typeDesc ? { typeDesc: song.noCopyrightRcmd.typeDesc } : {}),
            ...(song.noCopyrightRcmd.thirdPartySong ? { thirdPartySong: song.noCopyrightRcmd.thirdPartySong } : {}),
        }
    }
    return compact
}

export const useLocalStore = defineStore('localStore', {
    state: () => ({
        // 恢复旧队列时先等待用户操作，追加歌曲会开始下载，手动暂停后则保持暂停。
        isDownloading: null,
        downloadList: [],
        publicDownloads: false,
        downloadedFolderSettings: null,
        downloadedMusicFolder: null,
        localFolderSettings: [],
        localMusicFolder: null,
        localMusicClassify: null,

        currentSelectedFile: { name: null },

        currentType: null,
        currentSelectedInfo: null,
        currentSelectedSongs: null,
        currentSelectedFilePicUrl: null,
        isRefreshLocalFile: false,

        quitApp: null,
        lookupIndex: createLookupIndexState(),
    }),
    getters: {
        canDownload: state => !!state.downloadedFolderSettings || state.publicDownloads,
        getSongSearchText(state) {
            const { local, downloaded } = state.lookupIndex.songSearchByScope
            return (song, scope) => {
                const id = song?.id
                if (!id) return ''
                return scope === 'downloaded' ? downloaded[id] || local[id] || '' : local[id] || downloaded[id] || ''
            }
        },
    },
    actions: {
        updateDownloadList(list) {
            if (!this.canDownload) {
                noticeOpen('请先在设置中设置下载目录', 2)
                return
            }
            const wasEmpty = this.downloadList.length === 0
            const ids = new Set(this.downloadList.map(song => String(song.id)))
            for (const rawSong of Array.isArray(list) ? list : [list]) {
                if (!rawSong || rawSong.id == null) continue
                const id = String(rawSong.id)
                if (ids.has(id)) continue
                const song = normalizeDownloadSong(rawSong)
                if (!song) continue
                ids.add(id)
                this.downloadList.push(song)
            }
            if ((wasEmpty || this.isDownloading === null) && this.downloadList.length) this.isDownloading = true
            noticeOpen('已添加到下载列表', 2)
        },
        updateLookupIndex(type, indexData = {}) {
            const nextLookupIndex = {
                ...this.lookupIndex,
                songSearchByScope: {
                    ...this.lookupIndex.songSearchByScope,
                    [type]: indexData.songSearchById || {},
                },
            }

            if (type === 'downloaded') {
                nextLookupIndex.downloadedFoldersByName = indexData.foldersByName || {}
            }

            if (type === 'local') {
                nextLookupIndex.localFoldersByName = indexData.foldersByName || {}
                nextLookupIndex.albumsById = indexData.albumsById || {}
                nextLookupIndex.artistsById = indexData.artistsById || {}
            }

            this.lookupIndex = markRaw(nextLookupIndex)
            const selected = this.currentSelectedInfo
            if (selected?.scope !== type || !this.currentSelectedSongs) return
            if (this.currentType === 'localFiles') {
                this.updateLocalMusicDetail('localFiles', { type, name: selected.name, path: selected.dirPath })
            } else if (this.currentType === 'localAlbum' || this.currentType === 'localArtist') {
                this.updateLocalMusicDetail(this.currentType, null, selected.id)
            }
        },
        updateLocalMusicDetail(type, query, id) {
            this.currentType = type
            this.currentSelectedFilePicUrl = null
            if (type === 'localFiles') {
                const folderScope = query?.type === 'downloaded' ? 'downloaded' : 'local'
                const folders = folderScope === 'downloaded'
                    ? this.lookupIndex.downloadedFoldersByName : this.lookupIndex.localFoldersByName
                // 路径暂时不可用时保留原路径，避免误选其他目录下的同名文件夹。
                const dirPath = query?.path || query?.dirPath
                const folderEntry = folders[dirPath || query?.name]

                this.currentSelectedInfo = {
                    name: folderEntry?.name || query?.name || null,
                    dirPath: folderEntry?.dirPath || dirPath || null,
                    scope: folderScope,
                }
                this.currentSelectedSongs = Array.isArray(folderEntry?.songs) ? markRaw(folderEntry.songs) : []
            }
            if (type === 'localAlbum' || type === 'localArtist') {
                const index = type === 'localAlbum' ? this.lookupIndex.albumsById : this.lookupIndex.artistsById
                const entry = index[String(id)]
                this.currentSelectedInfo = { id: entry?.id || id, name: entry?.name || null, scope: 'local' }
                this.currentSelectedSongs = Array.isArray(entry?.songs) ? markRaw(entry.songs) : []
                const first = this.currentSelectedSongs[0]
                const fileUrl = first?.common?.fileUrl
                if (fileUrl && typeof windowApi !== 'undefined' && typeof windowApi.getLocalMusicImage === 'function') {
                    windowApi.getLocalMusicImage(fileUrl)
                        .then(cover => {
                            if (this.currentSelectedSongs?.[0] === first) this.currentSelectedFilePicUrl = cover
                        })
                        .catch(() => {})
                }
            }
        },
    },
    persistFields: ['downloadList'],
})
