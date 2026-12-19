const fs = require('node:fs/promises')
const path = require('node:path')
const { parseFile, parseBuffer } = require('music-metadata')
const { loadLocalLyricPayload } = require('../localLyrics')
const { getBufferLength, getImageMime, getImageMimeByPath, isPathInsideDirectory, toZeroCopyBuffer } = require('../ipcHelpers')

function embeddedCover(metadata) {
    let best
    let bestPriority = -1
    let bestSize = 0
    for (const pic of metadata?.common?.picture || []) {
        const size = getBufferLength(pic?.data)
        if (!size) continue
        // 正封和封底的类型都含 Cover，同等级图片才按大小选择。
        const label = `${pic.type} ${pic.description}`
        const priority = /front/i.test(label) ? 2 : /cover/i.test(label) ? 1 : 0
        if (priority > bestPriority || (priority === bestPriority && size > bestSize)) {
            best = pic
            bestPriority = priority
            bestSize = size
        }
    }
    if (!best) return null
    const mime = getImageMime(best.format, best.data)
    const data = toZeroCopyBuffer(best.data)
    return `data:${mime};base64,${data.toString('base64')}`
}

async function readCover(filePath, metadata) {
    const cover = embeddedCover(await metadata)
    if (cover) return cover

    const { dir, name } = path.parse(filePath)
    const candidates = [
        name + '.jpg', name + '.jpeg', name + '.png', name + '.webp',
        'cover.jpg', 'folder.jpg', 'cover.png', 'folder.png',
    ]
    // 取最大的图片，大小相同时保留原来的优先级。
    const pictures = await Promise.all(candidates.map(async filename => {
        const target = path.join(dir, filename)
        try {
            const stat = await fs.stat(target)
            return stat.isFile() && stat.size > 0 ? { target, size: stat.size } : null
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('检查封面失败:', target, error)
            return null
        }
    }))
    let best
    for (const picture of pictures) {
        if (picture && (!best || picture.size > best.size)) best = picture
    }
    if (!best) return null
    const data = await fs.readFile(best.target, 'base64')
    return `data:${getImageMimeByPath(best.target)};base64,${data}`
}

function registerLocalMediaIpc({ ipcMain, shell, getConfiguredMediaRoots, parseMetadata = parseFile }) {
    const covers = new Map()

    function getCover({ resolved: target, stat }) {
        // 同一路径的音频可能在读取期间被替换，只共享同一版本的标签。
        const key = [target, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('\0')
        if (!covers.has(key)) {
            const metadata = parseMetadata(target, { skipCovers: false }).catch(() => null)
            const cover = readCover(target, metadata).catch(error => {
                console.warn('读取封面失败:', target, error)
                return null
            }).finally(() => covers.delete(key))
            covers.set(key, { metadata, cover })
        }
        return covers.get(key)
    }

    async function inspectMediaPath(target) {
        if (typeof target !== 'string' || !target.trim()) return null
        const resolved = path.resolve(target)
        if (!getConfiguredMediaRoots().some(root => isPathInsideDirectory(root, resolved))) return null
        try {
            const stat = await fs.stat(resolved)
            return { resolved, stat }
        } catch (error) {
            if (error.code !== 'ENOENT') console.warn('无法访问媒体文件:', resolved, error)
            return null
        }
    }

    async function normalizeAllowedMediaPath(target) {
        const media = await inspectMediaPath(target)
        return media?.stat.isFile() ? media.resolved : ''
    }

    ipcMain.on('open-local-folder', async (_event, target) => {
        const media = await inspectMediaPath(target)
        if (media?.stat.isDirectory()) await shell.openPath(media.resolved)
        else if (media?.stat.isFile()) shell.showItemInFolder(media.resolved)
    })
    ipcMain.handle('get-image-base64', async (_event, filePath) => {
        const media = await inspectMediaPath(filePath)
        return media?.stat.isFile() ? getCover(media).cover : null
    })
    ipcMain.handle('get-local-song-assets', async (_event, filePath) => {
        const media = await inspectMediaPath(filePath)
        if (!media?.stat.isFile()) return null
        // 播放时封面和内嵌歌词来自同一份标签。外置歌词和图片仍可并行读取。
        const { metadata, cover } = getCover(media)
        const [localCover, lyric] = await Promise.all([cover, loadLocalLyricPayload(media.resolved, { metadata })])
        return { localCover, lyric }
    })
    ipcMain.handle('get-audio-cover-base64-buffer', async (_event, fileBuffer, mimeType) => {
        if (!fileBuffer) return null
        const buffer = toZeroCopyBuffer(fileBuffer)
        if (!buffer.length) return null
        const metadata = await parseBuffer(buffer, mimeType || undefined, { skipCovers: false }).catch(() => null)
        return embeddedCover(metadata)
    })
    ipcMain.handle('read-local-audio-buffer', async (_event, filePath) => {
        const target = await normalizeAllowedMediaPath(filePath)
        if (!target) throw new Error('unsupported-local-audio-buffer-request')
        return fs.readFile(target)
    })
    return normalizeAllowedMediaPath
}

module.exports = { registerLocalMediaIpc }
