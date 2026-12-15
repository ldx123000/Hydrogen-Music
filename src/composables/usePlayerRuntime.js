import { computed, effectScope, onScopeDispose, watch } from 'vue';
import { storeToRefs } from 'pinia';
import pinia from '../store/pinia';
import { usePlayerStore } from '../store/playerStore';
import { buildLyricsTimeline, createLyricIndexLookup } from '../utils/lyricCore';
import { applyLyricLineOffsets, getLyricOffsetSongKey } from '../utils/lyricLineOffset';
import { getSafeCurrentSeek, PLAYBACK_TICK_FAST_INTERVAL_MS, subscribePlaybackTick } from '../utils/player/playbackTicker';
import { getIndexedSong } from '../utils/songList';

export const LYRIC_INDEX_SYNC_BIAS_SEC = 0.2;

let stopLyricTicker = null;
let runtime = null;
let lyricSeekSettleTimer = null;
const LYRIC_SEEK_SETTLE_MS = 700;

const playerStore = usePlayerStore(pinia);
const {
    currentIndex,
    currentLyricIndex,
    lyric,
    lyricLineOffsets,
    lyricsObjArr,
    playing,
    songId,
    songList,
    time,
} = storeToRefs(playerStore);

function getCurrentSong() {
    return getIndexedSong(songList.value, currentIndex.value);
}

function getCurrentSongDurationSec() {
    const currentSong = getCurrentSong();
    const songDurationSec = Math.trunc(Number(currentSong?.dt || 0) / 1000);
    if (songDurationSec > 0) return songDurationSec;

    return Math.max(0, Math.floor(Number(time.value) || 0));
}

function stopLyricIndexSync() {
    if (!stopLyricTicker) return;
    stopLyricTicker();
    stopLyricTicker = null;
}

function clearLyricSeekSettleTimer() {
    if (!lyricSeekSettleTimer) return;

    clearTimeout(lyricSeekSettleTimer);
    lyricSeekSettleTimer = null;
}

function applyCurrentLyricIndex(index) {
    const normalizedIndex = Number.isInteger(index) ? index : -1;
    if (currentLyricIndex.value === normalizedIndex) return;

    playerStore.currentLyricIndex = normalizedIndex;
}

// 调整单行偏移时复用原始时间轴，不重新解析整首歌词。
const sourceTimeline = computed(() => buildLyricsTimeline(lyric.value, {
    songDurationSec: getCurrentSongDurationSec(),
    isLocal: getCurrentSong()?.type === 'local',
}));
const locateLyric = computed(() => createLyricIndexLookup(lyricsObjArr.value));

function clearTimeline() {
    playerStore.lyricsObjArr = null;
    applyCurrentLyricIndex(-1);
}

function rebuildLyricsTimeline() {
    if (!lyric.value) return clearTimeline();
    playerStore.lyricsObjArr = applyLyricLineOffsets(
        sourceTimeline.value,
        lyricLineOffsets.value,
        getLyricOffsetSongKey(getCurrentSong())
    );
    syncLyricIndexForSeek(getSafeCurrentSeek());
}

export function syncLyricIndexForSeek(seekSeconds) {
    const nextIndex = locateLyric.value(seekSeconds, LYRIC_INDEX_SYNC_BIAS_SEC);
    applyCurrentLyricIndex(nextIndex);
    return nextIndex;
}

function startLyricIndexSync(options = {}) {
    stopLyricIndexSync();
    if (!playing.value) return;

    stopLyricTicker = subscribePlaybackTick(snapshot => {
        syncLyricIndexForSeek(snapshot.seek);
    }, {
        id: 'lyric-runtime',
        interval: PLAYBACK_TICK_FAST_INTERVAL_MS,
        immediate: options.immediate !== false,
    });
}

function settleLyricIndexAfterSeek(seekSeconds) {
    const normalizedSeek = Number(seekSeconds);

    clearLyricSeekSettleTimer();
    stopLyricIndexSync();

    if (Number.isFinite(normalizedSeek)) {
        syncLyricIndexForSeek(normalizedSeek);
    }

    lyricSeekSettleTimer = setTimeout(() => {
        lyricSeekSettleTimer = null;
        startLyricIndexSync({ immediate: false });
    }, LYRIC_SEEK_SETTLE_MS);
}

export function initLyricRuntime() {
    if (runtime) return;
    runtime = effectScope();
    runtime.run(() => {
        watch(songId, clearTimeline, { immediate: true });
        watch([lyric, lyricLineOffsets], rebuildLyricsTimeline, { immediate: true });
        watch(playing, isPlaying => {
            if (isPlaying) return startLyricIndexSync();
            clearLyricSeekSettleTimer();
            stopLyricIndexSync();
        }, { immediate: true });

        if (typeof window === 'undefined') return;
        const handleSeekDragStart = () => {
            clearLyricSeekSettleTimer();
            stopLyricIndexSync();
        };
        const handlePlaybackSeeked = event => settleLyricIndexAfterSeek(event?.detail?.toTime);
        window.addEventListener('playback:seek-drag-start', handleSeekDragStart);
        window.addEventListener('mediaSession:seeked', handlePlaybackSeeked);
        onScopeDispose(() => {
            window.removeEventListener('playback:seek-drag-start', handleSeekDragStart);
            window.removeEventListener('mediaSession:seeked', handlePlaybackSeeked);
        });
    });
}

export function destroyLyricRuntime() {
    runtime?.stop();
    runtime = null;
    clearLyricSeekSettleTimer();
    stopLyricIndexSync();
}
