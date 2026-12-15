import { timeTag, timeTagMs, formatTime } from '../../shared/lrc.mjs'

export function createEmptyLyric() {
    return { lrc: { lyric: '' } }
}

export function createUnavailableLyric(text = '暂无歌词') {
    const content = String(text || '暂无歌词').trim() || '暂无歌词'
    return {
        lrc: { lyric: `[00:00.00]${content}` },
        hmLyricSource: 'placeholder',
        hmLyricPlaceholder: true,
    }
}

function looksRomanizedLyric(text) {
    const normalized = String(text || '').trim()
    if (!normalized) return false
    if (!/[A-Za-z]/.test(normalized)) return false
    if (/[\u4E00-\u9FFF\u3400-\u4DBF\u3040-\u30FF\u31F0-\u31FF\uFF66-\uFF9D\uAC00-\uD7AF]/.test(normalized)) return false
    return true
}

function buildTimedLyricText(preludeLines, rows, field) {
    const output = []
    if (field === 'lyric' && Array.isArray(preludeLines)) {
        preludeLines.forEach(line => {
            const text = String(line || '').trim()
            if (text) output.push(text)
        })
    }

    rows.forEach(row => {
        const text = String(row?.[field] || '').trim()
        if (!text) return
        output.push(`${formatTime(row.time)}${text}`)
    })

    return output.join('\n')
}

export function normalizeLyricPayload(lyric) {
    if (!lyric || typeof lyric !== 'object') return createEmptyLyric()

    const normalized = { ...lyric }
    for (const field of ['lrc', 'tlyric', 'romalrc', 'yrc', 'klyric']) {
        const value = normalized[field]
        if (typeof value === 'string') {
            normalized[field] = { lyric: value }
        }
    }
    return normalized
}

export function getLyricText(value) {
    if (typeof value === 'string') return value
    if (!value || typeof value !== 'object') return ''
    if (typeof value.lyric === 'string') return value.lyric
    return ''
}

export function splitCombinedCloudLyricPayload(lyric) {
    const normalized = normalizeLyricPayload(lyric)
    if (getLyricText(normalized.tlyric).trim() || getLyricText(normalized.romalrc).trim()) return normalized

    const originalLyricText = getLyricText(normalized.lrc).trim()
    if (!originalLyricText) return normalized

    const preludeLines = []
    const groupedRows = new Map()
    let duplicatedGroupCount = 0
    let romanizedGroupCount = 0
    let seenTimedLine = false

    for (const rawLine of originalLyricText.split(/\r?\n/)) {
        const tags = [...rawLine.matchAll(timeTag)]
        if (!tags.length) {
            if (!seenTimedLine && rawLine.trim()) preludeLines.push(rawLine.trim())
            continue
        }
        seenTimedLine = true
        const text = rawLine.replace(timeTag, '').trim()
        if (!text) continue
        for (const tag of tags) {
            const time = timeTagMs(tag)
            if (!groupedRows.has(time)) groupedRows.set(time, { time, texts: [] })
            groupedRows.get(time).texts.push(text)
        }
    }

    if (!groupedRows.size) return normalized

    const rows = Array.from(groupedRows.values())
        .sort((left, right) => left.time - right.time)
        .map(row => {
            const { texts } = row
            const nextRow = { time: row.time, lyric: '', tlyric: '', rlyric: '' }

            if (texts.length > 1) duplicatedGroupCount += 1
            if (texts.some(looksRomanizedLyric)) romanizedGroupCount += 1

            nextRow.lyric = texts[0] || ''
            if (texts.length === 2) {
                if (looksRomanizedLyric(texts[1])) nextRow.rlyric = texts[1]
                else nextRow.tlyric = texts[1]
                return nextRow
            }

            if (texts.length >= 3) {
                const secondaryTexts = texts.slice(1)
                const romaIndex = secondaryTexts.findIndex(looksRomanizedLyric)
                if (romaIndex >= 0) {
                    nextRow.rlyric = secondaryTexts[romaIndex] || ''
                    nextRow.tlyric = secondaryTexts.find((_, index) => index !== romaIndex) || ''
                } else {
                    nextRow.tlyric = secondaryTexts[0] || ''
                    nextRow.rlyric = secondaryTexts[1] || ''
                }
            }

            return nextRow
        })

    if (duplicatedGroupCount === 0) return normalized
    if (romanizedGroupCount === 0 && duplicatedGroupCount < 3) return normalized

    const lyricText = buildTimedLyricText(preludeLines, rows, 'lyric')
    const translatedLyricText = buildTimedLyricText([], rows, 'tlyric')
    const romanizedLyricText = buildTimedLyricText([], rows, 'rlyric')

    return {
        ...normalized,
        lrc: { lyric: lyricText },
        tlyric: { lyric: translatedLyricText },
        romalrc: { lyric: romanizedLyricText },
        hmLyricAutoSplit: true,
    }
}

function stripLyricTimeTags(text) {
    return String(text || '')
        .replace(/\[[^\]]+\]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
}

function isPlaceholderLyricText(text) {
    const normalized = stripLyricTimeTags(text)
    if (!normalized) return true
    return /^(?:暂无歌词|暂时没有歌词|未找到歌词|歌词未上传|纯音乐无歌词)$/i.test(normalized)
}

export function isPlaceholderLyricPayload(lyric) {
    if (!lyric || typeof lyric !== 'object') return true
    if (lyric.uncollected === true || lyric.nolyric === true) return true

    const texts = [lyric.lrc, lyric.tlyric, lyric.romalrc, lyric.yrc, lyric.klyric]
        .map(item => getLyricText(item).trim())
        .filter(Boolean)

    if (texts.length === 0) return true
    return texts.every(isPlaceholderLyricText)
}

export function hasUsableLyricPayload(lyric) {
    return !isPlaceholderLyricPayload(lyric)
}
