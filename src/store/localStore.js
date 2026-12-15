import { defineStore } from "pinia";
import { noticeOpen } from "../utils/dialog";

const createLookupIndexState = () => ({
    localFoldersByName: {},
    downloadedFoldersByName: {},
    albumsById: {},
    artistsById: {},
    songSearchByScope: {
        local: {},
        downloaded: {},
    },
})

export const useLocalStore = defineStore('localStore', {
    state: () => {
        return {
            // 恢复旧队列时先等待用户操作，追加歌曲会开始下载，手动暂停后则保持暂停。
            isDownloading: null,
            downloadList: [],
            downloadedFolderSettings: null,
            downloadedMusicFolder: null,
            localFolderSettings: [],
            localMusicFolder: null,
            localMusicClassify: null,

            currentSelectedFile: {name: null},

            currentType: null,
            currentSelectedInfo: null,
            currentSelectedSongs: null,
            currentSelectedFilePicUrl: null,
            isRefreshLocalFile: false,

            quitApp: null,
            lookupIndex: createLookupIndexState(),
        }
    },
    getters: {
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
            if(!this.downloadedFolderSettings) {noticeOpen("请先在设置中设置下载目录", 2);return}
            const wasEmpty = this.downloadList.length === 0
            const ids = new Set(this.downloadList.map(song => String(song.id)))
            for (const song of Array.isArray(list) ? list : [list]) {
                const id = String(song.id)
                if (ids.has(id)) continue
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

            if (type == 'downloaded') {
                nextLookupIndex.downloadedFoldersByName = indexData.foldersByName || {}
            }

            if (type == 'local') {
                nextLookupIndex.localFoldersByName = indexData.foldersByName || {}
                nextLookupIndex.albumsById = indexData.albumsById || {}
                nextLookupIndex.artistsById = indexData.artistsById || {}
            }

            this.lookupIndex = nextLookupIndex
        },
        updateLocalMusicDetail(type, query, id) {
            this.currentType = type
            this.currentSelectedFilePicUrl = null
            if(type == 'localFiles') {
                const folderScope = query?.type == 'downloaded' ? 'downloaded' : 'local'
                const folderLookupKey = query?.path || query?.dirPath || query?.name
                const folderEntry = folderScope == 'downloaded'
                    ? this.lookupIndex.downloadedFoldersByName?.[folderLookupKey] || this.lookupIndex.downloadedFoldersByName?.[query?.name]
                    : this.lookupIndex.localFoldersByName?.[folderLookupKey] || this.lookupIndex.localFoldersByName?.[query?.name]

                this.currentSelectedInfo = {
                    name: folderEntry?.name || query?.name || null,
                    dirPath: folderEntry?.dirPath || null,
                    scope: folderScope,
                }
                this.currentSelectedSongs = Array.isArray(folderEntry?.songs) ? folderEntry.songs : []
            }
            if (type === 'localAlbum' || type === 'localArtist') {
                const index = type === 'localAlbum' ? this.lookupIndex.albumsById : this.lookupIndex.artistsById
                const entry = index[String(id)]
                this.currentSelectedInfo = { id: entry?.id || id, name: entry?.name || null, scope: 'local' }
                this.currentSelectedSongs = entry?.songs || []
                const first = this.currentSelectedSongs[0]
                if (first) {
                    windowApi.getLocalMusicImage(first.common.fileUrl).then(cover => {
                        if (this.currentSelectedSongs?.[0] === first) this.currentSelectedFilePicUrl = cover
                    })
                }
            }
        }
    },
    persistFields: ['downloadList'],
})
