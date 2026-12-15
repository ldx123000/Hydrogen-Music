import { timeTag, timeTagSingle, timeTagMs, metadataLine } from '../shared/lrc.mjs';

const regNewLine = /\r?\n/;
const lyricCreditLine = /^(?:作词|作曲|编曲|词|曲|制作人|监制|混音|母带|录音|和声|人声编辑|吉他|贝斯|鼓|弦乐|program(?:ming)?|producer|arranger|composer|lyricist|lyrics?|written by|music|vocal|mix(?:ed)?(?: by)?|master(?:ed)?(?: by)?)\s*[:：]/i;

function isCreditLyricLine(text) {
    if (!text || typeof text !== 'string') return false;

    const normalized = text.trim();
    if (!normalized) return false;
    if (metadataLine.test(normalized)) return true;

    return lyricCreditLine.test(normalized);
}

function normalizePreludeCredits(rows) {
    if (!Array.isArray(rows) || rows.length === 0) return [];

    const normalized = [];
    for (const row of rows) {
        if (!row || typeof row !== 'object') continue;

        const lyricText = typeof row.lyric === 'string' ? row.lyric.trim() : '';
        if (!isCreditLyricLine(lyricText)) {
            normalized.push(row);
            continue;
        }

        normalized.push({ ...row, lyric: lyricText, tlyric: '', rlyric: '' });

        for (const extra of [row.tlyric, row.rlyric]) {
            const extraText = typeof extra === 'string' ? extra.trim() : '';
            if (!extraText || !isCreditLyricLine(extraText)) continue;

            normalized.push({ ...row, lyric: extraText, tlyric: '', rlyric: '' });
        }
    }

    return normalized;
}

function textLines(text, beforeFirstTag = false) {
    const lines = [];
    if (typeof text !== 'string') return lines;
    for (const raw of text.split(regNewLine)) {
        if (beforeFirstTag && timeTagSingle.test(raw)) break;
        const line = raw.trim();
        if (line && !metadataLine.test(line)) lines.push(line);
    }
    return lines;
}

function withPrelude(text, rows) {
    const prelude = textLines(text, true).map(lyric => ({
        lyric, tlyric: '', rlyric: '', time: 0, active: true,
    }));
    const timed = normalizePreludeCredits(rows);
    return prelude.length ? prelude.concat(timed) : timed;
}

function buildPureMusicRows(songDurationSec, withActive = false) {
    const tailRow = { lyric: '', time: songDurationSec };
    if (withActive) {
        return [
            { lyric: '纯音乐，请欣赏', tlyric: '', rlyric: '', time: 0, active: true },
            { lyric: '', tlyric: '', rlyric: '', time: songDurationSec, active: true },
        ];
    }

    return [
        { lyric: '纯音乐，请欣赏', time: 0 },
        tailRow,
    ];
}

// 保留整秒加小数的运算顺序，避免浮点舍入改变 120 ms 边界上的译文匹配。
function timelineSeconds(tag) {
    const ms = timeTagMs(tag);
    return Math.floor(ms / 1000) + (ms % 1000) / 1000;
}

function buildLocalMultiTrackTimeline(originalLyricText, translatedLyricText, romanizedLyricText, songDurationSec) {
    const byTime = new Map();

    const feed = (text, directField) => {
        if (!text || typeof text !== 'string') return;

        const lines = text.split(regNewLine);
        for (const rawLine of lines) {
            if (!rawLine) continue;

            const tags = Array.from(rawLine.matchAll(timeTag));
            if (!tags.length) continue;

            const lyricText = rawLine.slice(rawLine.lastIndexOf(']') + 1).trim();
            if (!lyricText) continue;

            for (const tag of tags) {
                const time = timelineSeconds(tag);

                if (!byTime.has(time)) {
                    byTime.set(time, { time, lyric: '', tlyric: '', rlyric: '', active: true });
                }

                const row = byTime.get(time);
                if (directField) {
                    if (!row[directField]) row[directField] = lyricText;
                    continue;
                }

                for (const field of ['lyric', 'tlyric', 'rlyric']) {
                    if (!row[field]) {
                        row[field] = lyricText;
                        break;
                    }
                }
            }
        }
    };

    feed(translatedLyricText, 'tlyric');
    feed(romanizedLyricText, 'rlyric');
    feed(originalLyricText);

    const rows = [...byTime.values()];
    if (rows.some(row => row.lyric.includes('纯音乐') || row.tlyric.includes('纯音乐'))) {
        return buildPureMusicRows(songDurationSec, true);
    }
    return withPrelude(originalLyricText, rows.sort((a, b) => a.time - b.time));
}

function parseTimedLyricList(text) {
    if (!text) return [];
    const lines = text.split(regNewLine);
    const parsed = [];
    for (const rawLine of lines) {
        if (!rawLine) continue;

        const tags = Array.from(rawLine.matchAll(timeTag));
        if (!tags.length) continue;

        const text = rawLine.replace(timeTag, '').trim();
        if (!text) continue;

        for (const tag of tags) {
            parsed.push({
                time: timelineSeconds(tag),
                text,
            });
        }
    }

    return parsed.sort((left, right) => left.time - right.time);
}

// 歌词按时间排列。同一时间有多行时，沿用最后一行的索引。
function lastIndexAtOrBefore(rows, target) {
    let left = 0;
    let right = rows.length;
    while (left < right) {
        const middle = (left + right) >> 1;
        if (rows[middle].time <= target) left = middle + 1;
        else right = middle;
    }
    return Math.max(0, left - 1);
}

function findNearestLine(lines, targetTime, maxDelta = 0.12) {
    if (!lines.length) return null;
    const baseIndex = lastIndexAtOrBefore(lines, targetTime);
    let best = null;
    let bestDelta = Infinity;
    for (let index = Math.max(0, baseIndex - 2); index <= Math.min(lines.length - 1, baseIndex + 2); index++) {
        const delta = Math.abs(lines[index].time - targetTime);
        if (delta < bestDelta) {
            best = lines[index];
            bestDelta = delta;
        }
    }

    return bestDelta <= maxDelta ? best : null;
}

function buildOnlineTimeline(originalLyricText, translatedLyricText, romanizedLyricText, songDurationSec) {
    const originalLines = parseTimedLyricList(originalLyricText);
    const translatedLines = parseTimedLyricList(translatedLyricText);
    const romanizedLines = parseTimedLyricList(romanizedLyricText);

    if (originalLines.some(item => item.text.includes('纯音乐')) || translatedLines.some(item => item.text.includes('纯音乐'))) {
        return buildPureMusicRows(songDurationSec, false);
    }

    const results = [];
    for (const item of originalLines) {
        const row = { lyric: item.text, tlyric: '', rlyric: '', time: item.time };
        if (!isCreditLyricLine(item.text)) {
            const translated = findNearestLine(translatedLines, item.time);
            if (translated && translated.text) row.tlyric = translated.text;

            const romanized = findNearestLine(romanizedLines, item.time);
            if (romanized && romanized.text) row.rlyric = romanized.text;
        }

        if (row.lyric) results.push(row);
    }

    return withPrelude(originalLyricText, results);
}

function buildPureTextTimeline(originalLyricText, translatedLyricText, romanizedLyricText, songDurationSec) {
    const originalLines = textLines(originalLyricText);
    if (!originalLines.length) return [];

    const translatedLines = textLines(translatedLyricText);
    const romanizedLines = textLines(romanizedLyricText);

    if (originalLines.some(text => text.includes('纯音乐')) || translatedLines.some(text => text.includes('纯音乐'))) {
        return buildPureMusicRows(songDurationSec, false);
    }

    const hasAlignedTranslated = translatedLines.length === originalLines.length;
    const hasAlignedRomanized = romanizedLines.length === originalLines.length;

    const normalizedDuration = Math.max(0, Number(songDurationSec) || 0);
    const processed = originalLines.map((line, index) => ({
        lyric: line,
        tlyric: hasAlignedTranslated ? translatedLines[index] || '' : '',
        rlyric: hasAlignedRomanized ? romanizedLines[index] || '' : '',
        time: 0,
        untimed: true,
        active: true,
    }));

    processed.push({
        lyric: '',
        tlyric: '',
        rlyric: '',
        time: normalizedDuration,
        untimed: true,
        active: true,
    });

    return processed;
}

export function buildLyricsTimeline(lyricPayload, { songDurationSec = 0, isLocal = false } = {}) {
    if (!lyricPayload || typeof lyricPayload !== 'object') return [];

    const originalLyricText = lyricPayload.lrc?.lyric || '';
    if (!originalLyricText) return [];

    const normalizedDuration = Math.max(0, Math.trunc(Number(songDurationSec) || 0));
    const translatedLyricText = lyricPayload.tlyric?.lyric || '';
    const romanizedLyricText = lyricPayload.romalrc?.lyric || '';
    const hasTimeTag = timeTagSingle.test(originalLyricText);

    if (!hasTimeTag) {
        return buildPureTextTimeline(
            originalLyricText,
            translatedLyricText,
            romanizedLyricText,
            normalizedDuration
        );
    }

    if (isLocal) {
        return buildLocalMultiTrackTimeline(
            originalLyricText,
            translatedLyricText,
            romanizedLyricText,
            normalizedDuration
        );
    }

    return buildOnlineTimeline(
        originalLyricText,
        translatedLyricText,
        romanizedLyricText,
        normalizedDuration
    );
}

// 只在更换时间轴时判断一次纯文本模式，播放期间直接二分定位。
export function createLyricIndexLookup(lyrics) {
    if (!lyrics?.length) return () => -1;
    if (lyrics.some(row => row.untimed)) {
        const first = Math.max(0, lyrics.findIndex(row => row.lyric?.trim()));
        return () => first;
    }
    return (seekSeconds, biasSec = 0.2) => {
        const seconds = Number(seekSeconds);
        return Number.isFinite(seconds) ? lastIndexAtOrBefore(lyrics, seconds + biasSec) : -1;
    };
}
