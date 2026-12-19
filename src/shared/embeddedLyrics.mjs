import { formatTime, timeTagSingle } from './lrc.mjs'
import { decodeAsfLyrics } from './asfLyrics.mjs'
import { readMp4Lyrics } from './mp4Lyrics.mjs'

const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })
const utf16BeDecoder = new TextDecoder('utf-16be')
const utf16LeDecoder = new TextDecoder('utf-16le')
export const sidecarExtPriority = Object.freeze({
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

export function hasTimedLyricText(text) {
    return typeof text === 'string' && timeTagSingle.test(text)
}

export function normalizeLyricText(text) {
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

export function decodeLyricBuffer(buffer) {
    if (!(buffer instanceof Uint8Array) || buffer.length === 0) return ''

    if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
        return normalizeLyricText(new TextDecoder().decode(buffer.subarray(3)))
    }

    if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
        return normalizeLyricText(utf16LeDecoder.decode(buffer.subarray(2)))
    }

    if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
        return normalizeLyricText(decodeUtf16BeBuffer(buffer.subarray(2)))
    }

    const guessedUtf16 = detectUtf16WithoutBom(buffer)
    if (guessedUtf16 === 'utf16le') return normalizeLyricText(utf16LeDecoder.decode(buffer))
    if (guessedUtf16 === 'utf16be') return normalizeLyricText(decodeUtf16BeBuffer(buffer))

    const decodedUtf8 = tryDecodeUtf8(buffer)
    if (decodedUtf8 !== null) {
        return normalizeLyricText(decodedUtf8)
    }

    return normalizeLyricText(new TextDecoder('gb18030').decode(buffer))
}

export function convertSyncTextToLrc(syncLyric) {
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

export function normalizeLyricCandidates(rawValue) {
    const normalized = []

    const visit = value => {
        if (!value) return

        if (Array.isArray(value)) {
            value.forEach(visit)
            return
        }

        // music-metadata returns binary tag values as Uint8Array, not Buffer.
        if (value instanceof Uint8Array) {
            const text = decodeLyricBuffer(value)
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

export function selectBestLyricCandidate(candidates) {
    if (!Array.isArray(candidates) || candidates.length === 0) return null
    return [...candidates].sort(compareCandidatePriority)[0] || null
}

function shouldReadLyricTag(tagId) {
    if (!tagId || tagId.includes('lyricist')) return false
    return tagId.includes('lyric') || tagId.includes('lrc') || wantedLyricTagIds.has(tagId)
}

export async function embeddedLyricCandidates(metadata, openMp4) {
    const candidates = []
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

    if (!candidates.length && openMp4) {
        try {
            const lyrics = await readMp4Lyrics(await openMp4())
            if (lyrics) pushCandidate(lyrics, 'lyrics')
        } catch (_) {}
    }

    return candidates
}
