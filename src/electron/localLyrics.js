const fs = require('fs')
const path = require('path')
const { parseFile } = require('music-metadata')
const {
    convertSyncTextToLrc, decodeLyricBuffer, embeddedLyricCandidates, hasTimedLyricText,
    normalizeLyricCandidates, normalizeLyricText, selectBestLyricCandidate, sidecarExtPriority,
} = require('../shared/embeddedLyrics.mjs')

async function findSidecarLyricFiles(filePath, options = {}) {
    const readdir = typeof options.readdir === 'function'
        ? options.readdir
        : fs.promises.readdir.bind(fs.promises)
    const parsedPath = path.parse(filePath)
    const baseName = parsedPath.name.normalize().toLowerCase()

    let entries = []
    try {
        entries = await readdir(parsedPath.dir, { withFileTypes: true })
    } catch (_) {
        try {
            entries = await readdir(parsedPath.dir)
        } catch (_) {
            return []
        }
    }

    const matched = []
    const exactExtensions = new Set()
    for (const entry of entries) {
        const name = typeof entry === 'string'
            ? entry
            : (entry && typeof entry.name === 'string' && typeof entry.isFile === 'function' && entry.isFile() ? entry.name : '')
        if (!name) continue
        const dotIndex = name.lastIndexOf('.')
        if (dotIndex <= 0) continue
        const extension = name.slice(dotIndex).toLowerCase()
        if (!Object.prototype.hasOwnProperty.call(sidecarExtPriority, extension)) continue
        const stem = name.slice(0, dotIndex)
        if (stem.normalize().toLowerCase() !== baseName) continue
        if (stem === parsedPath.name) exactExtensions.add(extension)
        matched.push({
            name,
            path: path.join(parsedPath.dir, name),
            extension,
            basename: baseName,
        })
    }

    const files = matched.filter(file => !exactExtensions.has(file.extension)
        || file.name.slice(0, -file.extension.length) === parsedPath.name)
    return files.sort((left, right) => {
        const leftPriority = sidecarExtPriority[left.extension] ?? 9
        const rightPriority = sidecarExtPriority[right.extension] ?? 9
        if (leftPriority !== rightPriority) return leftPriority - rightPriority
        const canonical = parsedPath.name + left.extension
        if (left.name !== right.name) {
            if (left.name === canonical) return -1
            if (right.name === canonical) return 1
        }
        return left.name.localeCompare(right.name)
    })
}

async function collectSidecarLyricCandidates(filePath, options = {}, stopAtTimed = false) {
    const readFile = typeof options.readFile === 'function'
        ? options.readFile
        : fs.promises.readFile.bind(fs.promises)
    const candidates = []
    async function readCandidate(target, extension) {
        try {
            const text = decodeLyricBuffer(await readFile(target))
            if (!text) return
            return { text, timed: hasTimedLyricText(text), sourceKind: 'sidecar', extension, order: candidates.length }
        } catch (_) {
            // ignore unreadable sidecar lyrics
        }
    }

    // 同名 .lrc 优先级最高。命中时间轴时避免为每次切歌遍历整个目录。
    let directPath
    let direct
    if (stopAtTimed && !options.readdir) {
        const { dir, name } = path.parse(filePath)
        directPath = path.join(dir, name + '.lrc')
        const stat = await fs.promises.lstat(directPath).catch(() => null)
        if (stat?.isFile()) {
            direct = await readCandidate(directPath, '.lrc')
            if (direct?.timed) return [direct]
        }
    }

    for (const sidecar of await findSidecarLyricFiles(filePath, options)) {
        const candidate = direct && sidecar.path === directPath
            ? direct
            : await readCandidate(sidecar.path, sidecar.extension)
        if (!candidate) continue
        candidates.push(candidate)
        if (candidate.timed && stopAtTimed) break
    }
    return candidates
}

async function collectEmbeddedLyricCandidates(filePath, options = {}) {
    const parseMetadata = typeof options.parseMetadata === 'function'
        ? options.parseMetadata
        : (targetPath => parseFile(targetPath, { duration: false, skipCovers: true }))
    let metadata
    try {
        metadata = await (options.metadata ?? parseMetadata(filePath))
    } catch {
        return []
    }
    const openMp4 = !options.parseMetadata && /\.(m4a|mp4|mpeg4)$/i.test(filePath)
        ? () => fs.openAsBlob(filePath) : null
    return embeddedLyricCandidates(metadata, openMp4)
}

async function loadLocalLyricPayload(filePath, options = {}) {
    if (!filePath || typeof filePath !== 'string') return false

    const sidecarCandidates = await collectSidecarLyricCandidates(filePath, options, true)
    let selected = selectBestLyricCandidate(sidecarCandidates)
    // 带时间轴的外置歌词优先级最高，此时无需再打开音频解析标签。
    if (!selected?.timed) {
        const embedded = await collectEmbeddedLyricCandidates(filePath, options)
        selected = selectBestLyricCandidate([...sidecarCandidates, ...embedded])
    }

    if (!selected || !selected.text) return false

    return {
        lrc: {
            lyric: selected.text,
        },
    }
}

module.exports = {
    collectEmbeddedLyricCandidates,
    collectSidecarLyricCandidates,
    convertSyncTextToLrc,
    decodeLyricBuffer,
    findSidecarLyricFiles,
    hasTimedLyricText,
    loadLocalLyricPayload,
    normalizeLyricCandidates,
    normalizeLyricText,
    selectBestLyricCandidate,
}
