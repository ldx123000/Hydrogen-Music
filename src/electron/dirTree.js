const fsp = require('node:fs/promises')
const path = require('path')
const { parseFile } = require('music-metadata')
const { nanoid } = require('nanoid')
const { decodeLyricBuffer } = require('./localLyrics')

const MUSIC_TYPES = new Set([
    '.aiff', '.aac', '.ape', '.asf', '.bwf', '.dsdiff', '.dsf', '.flac',
    '.mp2', '.matroska', '.mp3', '.mpc', '.mpeg4', '.ogg', '.opus', '.speex',
    '.theora', '.vorbis', '.wav', '.webm', '.wv', '.wma', '.m4a',
])
const METADATA_PARSE_CONCURRENCY = 4
const PROGRESS_BATCH_SIZE = 25
const PROGRESS_BATCH_INTERVAL_MS = 100

function createFolderNode(name, dirPath) {
    return {
        name,
        children: [],
        type: 'folder',
        dirPath,
    }
}

function createProgressReporter(onProgress) {
    let count = 0
    let lastEmittedCount = 0
    let lastEmitAt = 0
    let emitTimer = null

    const emitProgress = () => {
        if (emitTimer) {
            clearTimeout(emitTimer)
            emitTimer = null
        }
        if (count === lastEmittedCount) return
        if (!onProgress) return
        lastEmittedCount = count
        lastEmitAt = Date.now()
        onProgress(count)
    }

    const scheduleEmit = () => {
        if (emitTimer) return
        const elapsed = Date.now() - lastEmitAt
        const delay = Math.max(0, PROGRESS_BATCH_INTERVAL_MS - elapsed)
        emitTimer = setTimeout(() => {
            emitTimer = null
            emitProgress()
        }, delay)
    }

    return {
        increment() {
            count += 1
            if (count - lastEmittedCount >= PROGRESS_BATCH_SIZE || Date.now() - lastEmitAt >= PROGRESS_BATCH_INTERVAL_MS) {
                emitProgress()
                return
            }
            scheduleEmit()
        },
        flush() {
            emitProgress()
        },
        getCount() {
            return count
        },
    }
}

function indexSidecars(entries) {
    const exact = new Map()
    const folded = new Map()
    for (const entry of entries) {
        if (!entry.isFile() || !/\.(json|lrc)$/i.test(entry.name)) continue
        const { name, ext } = path.parse(entry.name)
        const key = name + ext.toLowerCase()
        if (!exact.has(key) || entry.name === key) exact.set(key, entry.name)
        const lower = key.normalize().toLowerCase()
        if (!folded.has(lower)) folded.set(lower, key)
    }
    // 扩展名忽略大小写，同一目录内的 A.wav 和 a.wav 各自优先匹配原名。
    if (!exact.size) return null
    return key => exact.get(key) ?? exact.get(folded.get(key.normalize().toLowerCase()))
}

function fileStamp(stat) {
    return [stat.size, stat.mtimeMs, stat.ctimeMs].join(':')
}

// 音频缺失的标题、歌手或专辑可能来自同名 JSON 和 LRC。替换、添加、移除都要使缓存失效。
async function sidecarStamp(filePath, findSidecar) {
    const { dir, name } = path.parse(filePath)
    let stamp = ''
    for (const ext of ['.json', '.lrc']) {
        const actualFilename = findSidecar(name + ext)
        if (!actualFilename) continue
        try {
            stamp += ext + fileStamp(await fsp.stat(path.join(dir, actualFilename)))
        } catch (error) {
            console.warn('读取附加文件状态失败:', actualFilename, error)
            return null
        }
    }
    return stamp
}

function hasCompleteTags(common) {
    return common.title?.trim() && common.album?.trim() && common.artists?.length
}

async function enrichMetadataFromSidecars(filePath, metadata, findSidecar) {
    let valid = true
    const parsedPath = path.parse(filePath)
    const metaName = findSidecar(parsedPath.name + '.json')
    if (metaName) {
        try {
            const metaRaw = await fsp.readFile(path.join(parsedPath.dir, metaName), 'utf8')
            const meta = JSON.parse(metaRaw)
            if ((!metadata.common.title || metadata.common.title.trim() === '') && meta?.name) {
                metadata.common.title = meta.name
            }
            if ((!metadata.common.artists || metadata.common.artists.length === 0) && Array.isArray(meta?.artists)) {
                metadata.common.artists = meta.artists
            }
            if ((!metadata.common.album || metadata.common.album.trim() === '') && meta?.album) {
                metadata.common.album = meta.album
            }
        } catch (error) {
            valid = false
            console.warn('读取歌曲信息文件失败:', metaName, error)
        }
    }

    const lrcName = findSidecar(parsedPath.name + '.lrc')
    if (hasCompleteTags(metadata.common) || !lrcName) return valid
    const lrcPath = path.join(parsedPath.dir, lrcName)

    try {
        const lrcBuffer = await fsp.readFile(lrcPath)
        const lrcText = decodeLyricBuffer(lrcBuffer)
        if (!lrcText) return valid
        const lines = lrcText.split(/\r?\n/)
        for (let i = 0; i < Math.min(lines.length, 50); i++) {
            const line = lines[i]
            const matched = line.match(/^\[(ar|ti|al):([^\]]*)\]/i)
            if (!matched) continue

            const key = matched[1].toLowerCase()
            const value = (matched[2] || '').trim()
            if (key === 'ar' && (!metadata.common.artists || metadata.common.artists.length === 0)) {
                const artists = value.split(/[，,\/|]/).map(item => item.trim()).filter(Boolean)
                if (artists.length > 0) metadata.common.artists = artists
            } else if (key === 'ti' && (!metadata.common.title || metadata.common.title.trim() === '')) {
                metadata.common.title = value
            } else if (key === 'al' && (!metadata.common.album || metadata.common.album.trim() === '')) {
                metadata.common.album = value
            }
        }
    } catch (error) {
        console.warn('读取歌词文件失败:', lrcPath, error)
        return false
    }
    return valid
}

async function createMusicFileNode(filePath, fileName, findSidecar, previous) {
    const fileStat = await fsp.stat(filePath)
    const audioStamp = fileStamp(fileStat)
    // 旧缓存把附加文件信息拼在音频指纹之后，刷新时保留原曲目 ID。
    const priorAudio = previous?.audioStamp ?? previous?.scanStamp?.split(/\.(?:json|lrc)/, 1)[0]
    const sameAudio = priorAudio === audioStamp
    let sidecars
    if (sameAudio) {
        if (previous.audioStamp && previous.sidecarStamp === undefined) return previous
        sidecars = findSidecar ? await sidecarStamp(filePath, findSidecar) : ''
        if (sidecars !== null && (previous.sidecarStamp === sidecars || previous.scanStamp === audioStamp + sidecars)) return previous
    }

    const ext = path.extname(fileName)

    const baseNode = {
        id: sameAudio ? previous.id : nanoid(),
        name: fileName,
        dirPath: filePath,
        modifiedTime: fileStat.mtimeMs,
    }

    try {
        const metadata = await parseFile(filePath, { skipCovers: true })
        // A single artist credit is not listed in `artists`; fall back to the credit.
        metadata.common.artists = metadata.common.getArtists()
        baseNode.audioStamp = audioStamp
        // 标签齐全时不依赖附加文件。空串表示暂时没有附加文件，null 表示读取失败需重试。
        if (!hasCompleteTags(metadata.common)) {
            if (sidecars === undefined) sidecars = findSidecar ? await sidecarStamp(filePath, findSidecar) : ''
            const valid = !findSidecar || await enrichMetadataFromSidecars(filePath, metadata, findSidecar)
            baseNode.sidecarStamp = valid ? sidecars : null
        }

        baseNode.common = {
            localTitle: path.basename(filePath, ext),
            fileUrl: filePath,
            title: metadata.common.title,
            artists: metadata.common.artists,
            album: metadata.common.album,
            albumartist: metadata.common.albumArtist,
            date: metadata.common.date,
            genre: metadata.common.genres,
            year: metadata.common.year,
        }
        baseNode.format = {
            bitrate: metadata.format.bitrate,
            bitsPerSample: metadata.format.bitsPerSample,
            container: metadata.format.container,
            duration: metadata.format.duration,
            sampleRate: metadata.format.sampleRate,
        }
    } catch (parseError) {
        console.warn('解析音乐文件失败:', filePath, parseError)
        baseNode.common = {
            localTitle: path.basename(filePath, ext),
            fileUrl: filePath,
            title: path.basename(filePath, ext),
            artists: [],
            album: '',
            albumartist: '',
            date: '',
            genre: '',
            year: '',
        }
        baseNode.format = {
            bitrate: 0,
            bitsPerSample: 0,
            container: ext.slice(1).toLowerCase(),
            duration: 0,
            sampleRate: 0,
        }
    }

    return baseNode
}

// 每个目录只读一次。按原顺序领取文件，限制 stat、标签和附加文件的总并发数。
async function scanDirectory(dirPath, name, progress, current, previous, unavailable) {
    const dirTree = createFolderNode(name, dirPath)
    const metadata = createFolderNode(name, dirPath)
    let entries
    try {
        entries = await fsp.readdir(dirPath, { withFileTypes: true })
    } catch (error) {
        unavailable.push(dirPath)
        console.error('读取目录失败:', dirPath, error)
        return { dirTree, metadata }
    }

    const findSidecar = indexSidecars(entries)
    const sameFolder = previous?.type === 'folder' && previous.dirPath === dirPath
    const prior = sameFolder ? previous.children : []
    const byName = new Map(prior.map(child => [child.name, child]))
    const files = []
    const nodes = new Array(entries.length)
    for (const [index, entry] of entries.entries()) {
        if (!current()) break
        if (entry.isDirectory()) {
            const child = await scanDirectory(path.join(dirPath, entry.name), entry.name, progress, current, byName.get(entry.name), unavailable)
            dirTree.children.push(child.dirTree)
            nodes[index] = child.metadata
        } else if (entry.isFile() && MUSIC_TYPES.has(path.extname(entry.name).toLowerCase())) {
            files.push(index)
        }
    }

    let cursor = 0
    async function worker() {
        while (current() && cursor < files.length) {
            const index = files[cursor++]
            const fileName = entries[index].name
            const filePath = path.join(dirPath, fileName)
            try {
                nodes[index] = await createMusicFileNode(filePath, fileName, findSidecar, byName.get(fileName))
                progress.increment()
            } catch (error) {
                console.warn('处理文件失败:', filePath, error)
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(files.length, METADATA_PARSE_CONCURRENCY) }, worker))
    metadata.children = nodes.filter(Boolean)
    const unchanged = sameFolder && prior.length === metadata.children.length
        && prior.every((child, index) => child === metadata.children[index])
    return { dirTree, metadata: unchanged ? previous : metadata }
}

module.exports = async function scanLocalMusicTree(baseDir, onProgress, current = () => true, previous) {
    const resolvedPath = path.resolve(baseDir)
    const progress = createProgressReporter(onProgress)
    const unavailable = []
    const result = await scanDirectory(resolvedPath, baseDir, progress, current, previous, unavailable)
    progress.flush()
    return { ...result, count: progress.getCount(), unavailable }
}
