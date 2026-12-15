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

function sidecarKey(name) {
    return process.platform === 'linux' ? name : name.toLowerCase()
}

async function enrichMetadataFromSidecars(filePath, metadata, names) {
    const complete = () => metadata.common.title?.trim() && metadata.common.album?.trim() && metadata.common.artists?.length
    if (complete()) return
    const parsedPath = path.parse(filePath)
    const metaName = parsedPath.name + '.json'
    if (names.has(sidecarKey(metaName))) {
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
            console.warn('读取歌曲信息文件失败:', metaName, error)
        }
    }

    const lrcName = parsedPath.name + '.lrc'
    if (complete() || !names.has(sidecarKey(lrcName))) return
    const lrcPath = path.join(parsedPath.dir, lrcName)

    try {
        const lrcBuffer = await fsp.readFile(lrcPath)
        const lrcText = decodeLyricBuffer(lrcBuffer)
        if (!lrcText) return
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
    }
}

async function createMusicFileNode(filePath, fileName, names) {
    const ext = path.extname(fileName)

    const baseNode = {
        id: nanoid(),
        name: fileName,
        dirPath: filePath,
    }

    const fileStat = await fsp.stat(filePath)
    baseNode.modifiedTime = fileStat.mtimeMs

    try {
        const metadata = await parseFile(filePath, { skipCovers: true })
        // A single artist credit is not listed in `artists`; fall back to the credit.
        metadata.common.artists = metadata.common.getArtists()
        await enrichMetadataFromSidecars(filePath, metadata, names)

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
async function scanDirectory(dirPath, name, progress, current) {
    const dirTree = createFolderNode(name, dirPath)
    const metadata = createFolderNode(name, dirPath)
    let entries
    try {
        entries = await fsp.readdir(dirPath, { withFileTypes: true })
    } catch (error) {
        console.error('读取目录失败:', dirPath, error)
        return { dirTree, metadata }
    }

    const names = new Set()
    for (const { name } of entries) {
        if (!/\.(json|lrc)$/i.test(name)) continue
        names.add(sidecarKey(name))
    }
    const files = []
    const nodes = new Array(entries.length)
    for (const [index, entry] of entries.entries()) {
        if (!current()) break
        if (entry.isDirectory()) {
            const child = await scanDirectory(path.join(dirPath, entry.name), entry.name, progress, current)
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
                nodes[index] = await createMusicFileNode(filePath, fileName, names)
                progress.increment()
            } catch (error) {
                console.warn('处理文件失败:', filePath, error)
            }
        }
    }
    await Promise.all(Array.from({ length: Math.min(files.length, METADATA_PARSE_CONCURRENCY) }, worker))
    metadata.children = nodes.filter(Boolean)
    return { dirTree, metadata }
}

module.exports = async function scanLocalMusicTree(baseDir, onProgress, current = () => true) {
    const resolvedPath = path.resolve(__dirname, baseDir)
    const progress = createProgressReporter(onProgress)
    const result = await scanDirectory(resolvedPath, baseDir, progress, current)
    progress.flush()
    return { ...result, count: progress.getCount() }
}
