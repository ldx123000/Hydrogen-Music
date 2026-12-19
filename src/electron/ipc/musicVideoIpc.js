const path = require('node:path')
const fs = require('node:fs/promises')
const { createWriteStream } = require('node:fs')
const { pipeline } = require('node:stream/promises')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const axios = require('axios')
const { parseUrlSafely, sanitizePathToken } = require('../ipcHelpers')
const { normalizeRequestHeaders, trustedBiliResourceHeaderNames } = require('../network')

const run = promisify(execFile)

function getVideoStorageRoots(baseFolder) {
    if (typeof baseFolder !== 'string' || !baseFolder.trim()) return []
    const base = path.resolve(baseFolder.trim())
    // 旧版直接把视频写在用户目录下。该目录只供查找，清理仅限专用缓存目录。
    return [path.join(base, 'HydrogenMusicVideoCache'), base]
}

function videoFileName(params) {
    const cid = sanitizePathToken(params.cid, 'cid')
    const quality = typeof params.quality === 'string' ? params.quality.trim() : ''
    const token = sanitizePathToken(quality ? quality.split(/\s+/).pop() : params.qn, 'quality')
    return `${cid}_${token}.mp4`
}

async function isFile(file) {
    try {
        const stat = await fs.stat(file)
        return stat.isFile() && stat.size > 0
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false
        throw error
    }
}

async function transcodeHevc(source, directory, signal) {
    const output = path.join(directory, 'avc.mp4')
    try {
        await run(require('../ffmpeg'), [
            '-loglevel', 'error', '-y', '-i', source, '-c:v', 'libx264',
            '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p',
            '-movflags', 'faststart', '-an', output,
        ], { windowsHide: true, signal })
        return output
    } catch (error) {
        signal.throwIfAborted()
        console.warn('视频转码失败，保留原始 HEVC 视频:', error.message)
        return source
    }
}

async function downloadVideo(url, option, destination, signal, onDownloadProgress) {
    const folder = path.dirname(destination)
    await fs.mkdir(folder, { recursive: true })
    // 临时目录与目标同盘，下载中断和并发清理都不会把半成品当成已完成的视频。
    const directory = await fs.mkdtemp(path.join(folder, '.download-'))
    try {
        const source = path.join(directory, 'original.mp4')
        const response = await axios.get(url, {
            signal, responseType: 'stream', onDownloadProgress,
            headers: normalizeRequestHeaders(option.headers, trustedBiliResourceHeaderNames),
        })
        await pipeline(response.data, createWriteStream(source), { signal })
        if (!(await isFile(source))) throw new Error('视频下载内容为空')
        const output = /hev1|hvc1|hevc/i.test(option.params.codec)
            ? await transcodeHevc(source, directory, signal)
            : source
        signal.throwIfAborted()
        await fs.rename(output, destination)
    } finally {
        await fs.rm(directory, { recursive: true, force: true })
    }
}

function registerMusicVideoIpc({ ipcMain, win, getWindow, settingsStore, musicVideoStore }) {
    const resolveWindow = typeof getWindow === 'function' ? getWindow : () => win
    const sendProgress = progress => {
        const activeWin = resolveWindow()
        if (!activeWin || activeWin.isDestroyed?.()) return
        if (!activeWin.webContents || activeWin.webContents.isDestroyed?.()) return
        activeWin.webContents.send('download-video-progress', progress)
        try { activeWin.setProgressBar(progress / 100) } catch (_) {}
    }
    const clearProgressBar = () => {
        const activeWin = resolveWindow()
        if (!activeWin || activeWin.isDestroyed?.()) return
        try { activeWin.setProgressBar(-1) } catch (_) {}
    }
    let active
    let videos
    const getRoots = () => getVideoStorageRoots(settingsStore.get('settings.local.videoFolder'))

    // 该模块是视频索引的唯一写入者。切歌只查内存，无需每次解析整个配置文件。
    function list() {
        if (!videos) {
            const stored = musicVideoStore.get('musicVideo')
            videos = Array.isArray(stored) ? stored : []
        }
        return videos
    }

    function replace(next) {
        musicVideoStore.set('musicVideo', next)
        videos = next
    }

    function save(params, file) {
        let timing = null
        if (params.timing) {
            if (typeof params.timing === 'string') {
                try { timing = JSON.parse(params.timing) } catch (_) { timing = null }
            } else if (Array.isArray(params.timing)) {
                timing = params.timing
            }
        }
        const next = list().filter(video => video.id != params.id)
        next.push({ ...params, path: file, timing })
        replace(next)
    }

    ipcMain.on('cancel-download-music-video', () => active?.controller.abort())

    ipcMain.handle('get-bili-video', async (_event, request) => {
        const roots = getRoots()
        if (!roots.length) return 'noSavePath'
        const url = parseUrlSafely(request?.url)
        if (url?.protocol !== 'https:' || !/\.(bilivideo\.com|bilivideo\.cn)$/.test(url.hostname)) return 'failed'
        const params = request.option?.params
        if (!params) return 'failed'

        const name = videoFileName(params)
        const destination = path.join(roots[0], name)
        active?.controller.abort()
        const controller = new AbortController()
        const { signal } = controller
        active = { controller, destination }

        try {
            for (const folder of roots) {
                const file = path.join(folder, name)
                const exists = await isFile(file)
                signal.throwIfAborted()
                if (exists) {
                    save(params, file)
                    return 'success'
                }
            }
            await downloadVideo(url.toString(), request.option, destination, signal, ({ loaded, total }) => {
                if (active?.controller !== controller || signal.aborted) return
                const progress = total ? Math.round(loaded / total * 100) : 0
                sendProgress(progress)
            })
            signal.throwIfAborted()
            save(params, destination)
            return 'success'
        } catch (error) {
            if (signal.aborted) return 'cancel'
            console.error('缓存音乐视频失败:', error.message)
            return 'failed'
        } finally {
            if (active?.controller === controller) {
                active = null
                clearProgressBar()
            }
        }
    })

    ipcMain.handle('music-video-isexists', async (_event, payload = {}) => {
        const id = payload?.id
        if (id == null || id === '') return false
        const snapshot = list()
        const index = snapshot.findIndex(video => video.id == id)
        const video = snapshot[index]
        if (!video?.path) return false
        const file = path.resolve(video.path)
        if (!(await isFile(file))) return false
        const current = list()
        const currentIndex = current === snapshot ? index : current.indexOf(video)
        if (currentIndex < 0) return false
        return { data: { ...video, path: file }, index: currentIndex }
    })

    ipcMain.handle('clear-unused-video', async () => {
        const [folder] = getRoots()
        if (!folder) return 'noSavePath'
        let entries
        try {
            entries = await fs.readdir(folder, { withFileTypes: true })
        } catch (error) {
            if (error.code === 'ENOENT') return true
            throw error
        }
        const videosAtStart = list()
        const tracked = new Set(videosAtStart.filter(video => video.path).map(video => path.resolve(video.path)))
        for (const entry of entries) {
            if (videosAtStart !== list()) break
            if (!entry.isFile() || !/\.mp4$/i.test(entry.name)) continue
            const file = path.join(folder, entry.name)
            if (!tracked.has(file) && file !== active?.destination) await fs.rm(file, { force: true })
        }
        return true
    })

    ipcMain.handle('delete-music-video', (_event, id) => {
        const next = list().filter(video => video.id != id)
        if (next.length === list().length) return false
        replace(next)
        return true
    })
}

module.exports = { registerMusicVideoIpc, getVideoStorageRoots }
