// 队列和随机顺序加起来可能超过 WebView 的 localStorage 上限。
// WebView 的 localStorage 延迟落盘。队列和进度分开存入 IndexedDB，暂停时只写进度。
const PLAYLIST_KEY = 'hm:web:last-playlist'
const PROGRESS_KEY = 'hm:web:last-progress'
let database
let pendingWrite

function openDatabase() {
    if (!database) {
        database = new Promise((resolve, reject) => {
            const request = indexedDB.open('hydrogen-playback', 1)
            request.onupgradeneeded = () => request.result.createObjectStore('queue')
            request.onerror = () => reject(request.error)
            request.onsuccess = () => {
                const db = request.result
                db.onversionchange = () => {
                    db.close()
                    database = null
                }
                db.onclose = () => { database = null }
                resolve(db)
            }
        }).catch(error => {
            database = null
            throw error
        })
    }
    return database
}

async function transaction(mode, run) {
    const db = await openDatabase()
    return new Promise((resolve, reject) => {
        const tx = db.transaction('queue', mode)
        const result = run(tx.objectStore('queue'))
        tx.oncomplete = () => resolve(result)
        tx.onabort = () => reject(tx.error)
    })
}

export async function getLastPlaylist() {
    await pendingWrite
    let saved = localStorage.getItem(PLAYLIST_KEY)
    let progress
    if (typeof indexedDB !== 'undefined') {
        try {
            const records = await transaction('readonly', store => ({
                playlist: saved === null ? store.get('last') : null,
                progress: store.get('progress'),
            }))
            saved ??= records.playlist.result
            progress = records.progress.result
        } catch (error) {
            if (!saved) throw error
            console.warn('无法打开播放数据库，读取本地队列', error)
        }
    }
    if (!saved) return null
    let playlist = JSON.parse(saved)
    // 0.6.4 对已序列化的队列又做了一次 JSON.stringify。
    if (typeof playlist === 'string') playlist = JSON.parse(playlist)
    if (!Array.isArray(playlist?.songList)) return null

    try {
        const local = JSON.parse(localStorage.getItem(PROGRESS_KEY))
        if (!progress || local?.updatedAt > progress.updatedAt) progress = local
    } catch {
        // 损坏的旧记录不影响数据库中的进度。
    }
    if (!Number.isFinite(progress?.progress) || progress.progress < 0) return playlist
    if (progress.updatedAt == null) {
        if (String(progress.songId) !== String(playlist.songId)) return playlist
    } else if (progress.updatedAt < (playlist.updatedAt || 0)) return playlist
    return { ...playlist, ...progress }
}

function saveRecord(key, value) {
    const full = key === 'last'
    const saveLocal = () => {
        localStorage.setItem(full ? PLAYLIST_KEY : PROGRESS_KEY, full ? value : JSON.stringify(value))
        if (full) localStorage.removeItem(PROGRESS_KEY)
    }
    if (typeof indexedDB === 'undefined') return saveLocal()

    // 同一个对象仓库的写事务按创建顺序执行。新队列和旧进度的清理必须一起提交。
    const write = transaction('readwrite', store => {
        store.put(value, key)
        if (full) store.delete('progress')
    }).then(() => {
        if (full) localStorage.removeItem(PLAYLIST_KEY)
        localStorage.removeItem(PROGRESS_KEY)
    }, error => {
        console.warn('写入播放数据库失败，改用本地存储', error)
        saveLocal()
    }).finally(() => {
        if (pendingWrite === write) pendingWrite = null
    })
    pendingWrite = write
    return write
}

export function saveLastPlaylist(playlist) {
    return saveRecord('last', typeof playlist === 'string' ? playlist : JSON.stringify(playlist))
}

export function saveLastPlaybackProgress(progress) {
    return saveRecord('progress', { ...progress, updatedAt: Date.now() })
}
