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
            isFirstDownload: true,
            isDownloading: false,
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
    actions: {
        updateDownloadList(list) {
            if(!this.downloadedFolderSettings) {noticeOpen("请先在设置中设置下载目录", 2);return}
            const ids = new Set()
            this.downloadList = this.downloadList.concat(list).filter(song => {
                const id = String(song.id)
                if (ids.has(id)) return false
                ids.add(id)
                return true
            })
            if(!this.isDownloading && this.isFirstDownload) {
                windowApi.startDownload()
                this.isFirstDownload = false
            }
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
        getSongSearchText(song, scope = null) {
            const songId = String(song?.id || '')
            if (!songId) return ''

            if (scope && this.lookupIndex.songSearchByScope?.[scope]?.[songId]) {
                return this.lookupIndex.songSearchByScope[scope][songId]
            }

            return this.lookupIndex.songSearchByScope?.local?.[songId]
                || this.lookupIndex.songSearchByScope?.downloaded?.[songId]
                || ''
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
