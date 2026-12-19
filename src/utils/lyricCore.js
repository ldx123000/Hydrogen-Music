import { getLyricTracks, lyricLineBreak, timeTag, timeTagSingle, timeTagMs, metadataLine } from '../shared/lrc.mjs';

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
    for (const raw of text.split(lyricLineBreak)) {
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

function isPureMusicLine(text) {
    return /^纯音乐(?:[，,、：:\s]*(?:请欣赏|无歌词))?[。！？!?.]*$/.test(text);
}

function buildPureMusicRows(songDurationSec, withActive = false) {
    const row = (lyric, time) => withActive
        ? { lyric, tlyric: '', rlyric: '', time, active: true }
        : { lyric, time };
    const rows = [row('纯音乐，请欣赏', 0)];
    // 时长尚未加载时，零秒的空行会覆盖提示。
    if (songDurationSec > 0) rows.push(row('', songDurationSec));
    return rows;
}

function buildLocalMultiTrackTimeline(originalLyricText, translatedLyricText, romanizedLyricText, songDurationSec) {
    const byTime = new Map();

    const feed = (text, directField) => {
        if (!text || typeof text !== 'string') return;

        const lines = text.split(lyricLineBreak);
        for (const rawLine of lines) {
            if (!rawLine) continue;

            const tags = Array.from(rawLine.matchAll(timeTag));
            if (!tags.length) continue;

            const lyricText = rawLine.replace(timeTag, '').trim();
            if (!lyricText) continue;

            for (const tag of tags) {
                const time = timeTagMs(tag) / 1000;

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
    if (rows.some(row => isPureMusicLine(row.lyric) || isPureMusicLine(row.tlyric))) {
        return buildPureMusicRows(songDurationSec, true);
    }
    return withPrelude(originalLyricText, rows.sort((a, b) => a.time - b.time));
}

function parseTimedLyricList(text) {
    if (!text) return [];
    const lines = text.split(lyricLineBreak);
    const parsed = [];
    for (const rawLine of lines) {
        if (!rawLine) continue;

        const tags = Array.from(rawLine.matchAll(timeTag));
        if (!tags.length) continue;

        const text = rawLine.replace(timeTag, '').trim();
        if (!text) continue;

        for (const tag of tags) {
            parsed.push({
                time: timeTagMs(tag),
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

// 在线歌词匹配始终使用整数毫秒，避免恰好 120 ms 的译文被浮点误差排除。
function findNearestLine(lines, targetTime, maxDelta = 120) {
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

    if (originalLines.some(item => isPureMusicLine(item.text)) || translatedLines.some(item => isPureMusicLine(item.text))) {
        return buildPureMusicRows(songDurationSec, false);
    }

    const results = [];
    for (const item of originalLines) {
        const row = { lyric: item.text, tlyric: '', rlyric: '', time: item.time / 1000 };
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

    if (originalLines.some(isPureMusicLine) || translatedLines.some(isPureMusicLine)) {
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

    const { original, translation, romanization } = getLyricTracks(lyricPayload);
    if (!original) return [];

    const normalizedDuration = Math.max(0, Number(songDurationSec) || 0);
    if (!timeTagSingle.test(original)) {
        return buildPureTextTimeline(original, translation, romanization, normalizedDuration);
    }

    const buildTimed = isLocal ? buildLocalMultiTrackTimeline : buildOnlineTimeline;
    return buildTimed(original, translation, romanization, normalizedDuration);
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
        if (!Number.isFinite(seconds)) return -1;
        const target = seconds + biasSec;
        // 抵消播放位置与提前量相加时的舍入误差。
        return lastIndexAtOrBefore(lyrics, target + Math.abs(target) * Number.EPSILON);
    };
}
