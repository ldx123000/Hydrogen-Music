const fs = require('fs')
const path = require('path')
const iconv = require('iconv-lite')
const { parseFile } = require('music-metadata')
const { formatTime, timeTagSingle } = require('../shared/lrc.mjs')
const { decodeAsfLyrics } = require('./asfLyrics')
const { readMp4Lyrics } = require('./mp4Lyrics')

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })
const utf16BeDecoder = new TextDecoder('utf-16be')
const sidecarExtPriority = Object.freeze({
    '.lrc': 0,
    '.txt': 1,
})
const wantedLyricTagIds = new Set([
    'lyrics',
    'unsyncedlyrics',
    'unsynchronisedlyrics',
    'uslt',
    'sylt',
    'lrc',
    'lyrics_lrc',
    'syncedlyrics',
    'lyric',
    'lyricstext',
    '©lyr',
    '----:com.apple.itunes:lyrics',
])

function hasTimedLyricText(text) {
    return typeof text === 'string' && timeTagSingle.test(text)
}

function normalizeLyricText(text) {
    if (typeof text !== 'string') return ''

    const normalizedLines = text
        .replace(/\r\n?/g, '\n')
        .replace(/^\uFEFF/, '')
        .split('\n')
        .map(line => line.replace(/\u0000/g, '').trim())
        .filter(Boolean)

    return normalizedLines.join('\n').trim()
}

function formatLrcTimestamp(timeMs) {
    return formatTime(Math.max(0, Math.round(Number(timeMs) || 0)))
}

function decodeUtf16BeBuffer(buffer) {
    const evenLength = buffer.length - (buffer.length % 2)
    return utf16BeDecoder.decode(buffer.subarray(0, evenLength))
}

function detectUtf16WithoutBom(buffer) {
    const evenLength = Math.min(buffer.length - (buffer.length % 2), 256)
    if (evenLength < 4) return null

    let evenNulls = 0
    let oddNulls = 0
    const pairs = evenLength / 2

    for (let index = 0; index < evenLength; index += 2) {
        if (buffer[index] === 0x00) evenNulls += 1
        if (buffer[index + 1] === 0x00) oddNulls += 1
    }

    const evenRatio = evenNulls / pairs
    const oddRatio = oddNulls / pairs

    if (oddRatio >= 0.35 && evenRatio <= 0.1) return 'utf16le'
    if (evenRatio >= 0.35 && oddRatio <= 0.1) return 'utf16be'

    return null
}

function tryDecodeUtf8(buffer) {
    try {
        return utf8FatalDecoder.decode(buffer)
    } catch (_) {
        return null
    }
}

function decodeLyricBuffer(buffer) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) return ''

    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
        return normalizeLyricText(buffer.subarray(3).toString('utf8'))
    }

    if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
        return normalizeLyricText(buffer.subarray(2).toString('utf16le'))
    }

    if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
        return normalizeLyricText(decodeUtf16BeBuffer(buffer.subarray(2)))
    }

    const guessedUtf16 = detectUtf16WithoutBom(buffer)
    if (guessedUtf16 === 'utf16le') return normalizeLyricText(buffer.toString('utf16le'))
    if (guessedUtf16 === 'utf16be') return normalizeLyricText(decodeUtf16BeBuffer(buffer))

    const decodedUtf8 = tryDecodeUtf8(buffer)
    if (decodedUtf8 !== null) {
        return normalizeLyricText(decodedUtf8)
    }

    return normalizeLyricText(iconv.decode(buffer, 'gb18030'))
}

function convertSyncTextToLrc(syncLyric) {
    if (!syncLyric || !Array.isArray(syncLyric.syncText)) return ''

    const lines = syncLyric.syncText
        .map(entry => {
            if (!entry || typeof entry !== 'object') return null

            const lyricText = normalizeLyricText(String(entry.text || ''))
            const rawTime = entry.timestamp ?? entry.timeStamp
            const timeMs = Number(rawTime)

            if (!lyricText || !Number.isFinite(timeMs)) return null
            return {
                text: lyricText,
                timeMs,
            }
        })
        .filter(Boolean)
        .sort((left, right) => left.timeMs - right.timeMs)
        .map(entry => `${formatLrcTimestamp(entry.timeMs)}${entry.text}`)

    return normalizeLyricText(lines.join('\n'))
}

function normalizeLyricCandidates(rawValue) {
    const normalized = []

    const visit = value => {
        if (!value) return

        if (Array.isArray(value)) {
            value.forEach(visit)
            return
        }

        // music-metadata returns binary tag values as Uint8Array, not Buffer.
        if (value instanceof Uint8Array) {
            const text = decodeLyricBuffer(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
            if (text) normalized.push(text)
            return
        }

        if (typeof value === 'string') {
            const text = normalizeLyricText(value)
            if (text) normalized.push(text)
            return
        }

        if (typeof value !== 'object') return

        if (value.lrc && typeof value.lrc === 'object' && typeof value.lrc.lyric === 'string') {
            const text = normalizeLyricText(value.lrc.lyric)
            if (text) normalized.push(text)
        }

        if (typeof value.lyric === 'string') {
            const text = normalizeLyricText(value.lyric)
            if (text) normalized.push(text)
        }

        if (typeof value.text === 'string') {
            const text = normalizeLyricText(value.text)
            if (text) normalized.push(text)
        }

        if (Array.isArray(value.syncText)) {
            const lrcText = convertSyncTextToLrc(value)
            if (lrcText) normalized.push(lrcText)
        }
    }

    visit(rawValue)
    return normalized
}

function getCandidatePriority(candidate) {
    const sourcePriority = candidate.sourceKind === 'sidecar'
        ? (candidate.timed ? 0 : 2)
        : (candidate.timed ? 1 : 3)

    const tagPriority = candidate.sourceKind === 'embedded'
        ? getEmbeddedTagPriority(candidate.tagId)
        : 0

    const extPriority = candidate.sourceKind === 'sidecar'
        ? (sidecarExtPriority[candidate.extension] ?? 9)
        : 0

    return [sourcePriority, tagPriority, extPriority, candidate.order]
}

function getEmbeddedTagPriority(tagId) {
    const normalized = String(tagId || '').toLowerCase()
    if (!normalized) return 9
    if (normalized.includes('unsyncedlyrics')) return 1
    if (normalized.includes('lyrics_lrc') || normalized === 'lrc' || normalized.includes('syncedlyrics') || normalized.includes('sylt')) {
        return 0
    }
    if (normalized === 'lyrics' || normalized.includes(':lyrics') || normalized.includes('unsynchronisedlyrics') || normalized.includes('uslt')) {
        return 1
    }
    return 2
}

function compareCandidatePriority(left, right) {
    const leftPriority = getCandidatePriority(left)
    const rightPriority = getCandidatePriority(right)

    for (let index = 0; index < leftPriority.length; index++) {
        if (leftPriority[index] === rightPriority[index]) continue
        return leftPriority[index] - rightPriority[index]
    }

    return 0
}

function selectBestLyricCandidate(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null
    return [...candidates].sort(compareCandidatePriority)[0] || null
}

function shouldReadLyricTag(tagId) {
    if (!tagId || tagId.includes('lyricist')) return false
    return tagId.includes('lyric') || tagId.includes('lrc') || wantedLyricTagIds.has(tagId)
}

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
    const candidates = []

    let metadata = null
    try {
        metadata = await (options.metadata ?? parseMetadata(filePath))
    } catch (_) {
        metadata = null
    }

    if (!metadata || typeof metadata !== 'object') return candidates

    const pushCandidate = (rawValue, tagId = '') => {
        const normalizedTexts = normalizeLyricCandidates(rawValue)
        normalizedTexts.forEach(text => {
            candidates.push({
                text,
                timed: hasTimedLyricText(text),
                sourceKind: 'embedded',
                extension: '',
                tagId,
                order: candidates.length,
            })
        })
    }

    const nativeTags = metadata.native || {}
    for (const type of Object.keys(nativeTags)) {
        const entries = nativeTags[type] || []
        for (const tag of entries) {
            const tagId = String(tag && tag.id || '').toLowerCase()
            if (!shouldReadLyricTag(tagId)) continue
            if (/^wm\/lyrics_synchroni[sz]ed$/.test(tagId) && tag.value instanceof Uint8Array) {
                pushCandidate(decodeAsfLyrics(tag.value, metadata.format), tagId)
            } else {
                pushCandidate(tag.value, tagId)
            }
        }
    }

    pushCandidate(metadata.common && metadata.common.lyrics, 'common:lyrics')

    if (!candidates.length && !options.parseMetadata && /\.(m4a|mp4|mpeg4)$/i.test(filePath)) {
        try {
            const lyrics = await readMp4Lyrics(filePath)
            if (lyrics) pushCandidate(lyrics, 'lyrics')
        } catch (_) {}
    }

    return candidates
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
