import { effectScope, onScopeDispose, watch } from 'vue';
import { storeToRefs } from 'pinia';
import pinia from '../store/pinia';
import { usePlayerStore } from '../store/playerStore';
import { buildCoverBackdropCandidates } from './coverBackdrop';
import { getSongDisplayName } from './songName';
import { getSongDurationSeconds, normalizePlaybackDuration } from './player/activationProgress.mjs';
import { getIndexedSong } from './songList';

let bridge = null;
let windowRevision = 0;
let seekSerial = 0;
let songSerial = 0;
let syncSequence = 0;
let songSyncKey = '';

const playerStore = usePlayerStore(pinia);
const {
    coverBlur,
    currentIndex,
    currentLyricIndex,
    isDesktopLyricOpen,
    localBase64Img,
    lyricsObjArr,
    playing,
    progress,
    showSongTranslation,
    songId,
    songList,
    time,
    videoIsPlaying,
} = storeToRefs(playerStore);

function getCurrentDurationSeconds(song = getIndexedSong(songList.value, currentIndex.value)) {
    return normalizePlaybackDuration(time.value) || getSongDurationSeconds(song);
}

function buildCoverBackdropPayload(song) {
    const shouldShowBackdrop = !!(song && coverBlur.value && !videoIsPlaying.value);
    const urls = shouldShowBackdrop
        ? buildCoverBackdropCandidates(song, localBase64Img.value, { includeAlbumPicUrl: true })
        : [];

    return {
        urls,
        isSiren: shouldShowBackdrop && song?.source === 'siren',
    };
}

function pushPayload(payload) {
    window.electronAPI.updateLyricData({ ...payload, syncSequence: ++syncSequence });
}

function getSongSyncIdentity() {
    const normalizedSongId = songId.value == null ? '' : String(songId.value);
    const normalizedCurrentIndex = Number.isInteger(currentIndex.value) ? currentIndex.value : -1;
    const nextKey = `${normalizedSongId}:${normalizedCurrentIndex}`;
    if (nextKey !== songSyncKey) {
        songSyncKey = nextKey;
        songSerial += 1;
    }

    return {
        songId: normalizedSongId,
        songSerial,
    };
}

function buildSongChangePayload() {
    const currentSong = getIndexedSong(songList.value, currentIndex.value);
    const duration = getCurrentDurationSeconds(currentSong);
    const syncIdentity = getSongSyncIdentity();
    const currentProgress = Number(progress.value || 0);

    return {
        type: 'song-change',
        ...syncIdentity,
        progress: currentProgress,
        currentLyricIndex: Number.isInteger(currentLyricIndex.value) ? currentLyricIndex.value : -1,
        playing: !!playing.value,
        song: currentSong
            ? {
                  name: String(getSongDisplayName(currentSong, '未知歌曲', showSongTranslation.value)),
                  ar: Array.isArray(currentSong.ar)
                      ? currentSong.ar.map(artist => ({ name: String(artist?.name || '未知艺术家') }))
                      : [{ name: '未知艺术家' }],
                  type: String(currentSong.type || 'online'),
                  duration,
              }
            : null,
        duration,
        lyrics: Array.isArray(lyricsObjArr.value)
            ? lyricsObjArr.value.map(row => ({
                  lyric: String(row?.lyric || ''),
                  tlyric: String(row?.tlyric || ''),
                  rlyric: String(row?.rlyric || ''),
                  time: Number(row?.time || 0),
              }))
            : [],
        coverBackdrop: buildCoverBackdropPayload(currentSong),
    };
}

// song-change 已包含播放状态和位置，打开窗口或渲染进程请求数据时只需发一次。
function syncOpenWindow() {
    let dragging = false;
    let lastPosition = null;
    function sendSong() {
        const payload = buildSongChangePayload();
        pushPayload(payload);
        lastPosition = {
            songSerial: payload.songSerial,
            currentIndex: payload.currentLyricIndex,
            progress: payload.progress,
            duration: payload.duration,
        };
    }

    function sendProgress(seek = false) {
        if (dragging) return;
        const identity = getSongSyncIdentity();
        const position = Number(progress.value || 0);
        const index = Number.isInteger(currentLyricIndex.value) ? currentLyricIndex.value : -1;
        const duration = getCurrentDurationSeconds();
        if (!seek && lastPosition?.songSerial === identity.songSerial &&
            lastPosition.currentIndex === index && lastPosition.duration === duration &&
            lastPosition.progress === position) return;
        lastPosition = { ...identity, currentIndex: index, progress: position, duration };
        pushPayload({
            type: 'lyric-progress',
            ...lastPosition,
            currentTime: position,
            ...(seek ? { syncReason: 'seek', seekSerial: ++seekSerial } : {}),
        });
    }

    const onDrag = () => { dragging = true; };
    const onSeek = () => {
        dragging = false;
        sendProgress(true);
    };
    window.addEventListener('playback:seek-drag-start', onDrag);
    window.addEventListener('mediaSession:seeked', onSeek);
    const removeRequestListener = window.electronAPI.getCurrentLyricData(sendSong);
    onScopeDispose(() => {
        removeRequestListener?.();
        window.removeEventListener('playback:seek-drag-start', onDrag);
        window.removeEventListener('mediaSession:seeked', onSeek);
    });

    watch([songId, currentIndex, lyricsObjArr, showSongTranslation, coverBlur, localBase64Img, videoIsPlaying],
        sendSong, { immediate: true, flush: 'post' });
    watch(playing, () => {
        pushPayload({ type: 'play-state', ...getSongSyncIdentity(), playing: playing.value });
        sendProgress();
    }, { flush: 'post' });
    // 进度和歌词索引由同一播放时钟驱动。等这一轮状态更新结束后再发，避免错开一拍。
    watch([progress, currentLyricIndex, time], () => sendProgress(), { flush: 'post' });
}

export async function toggleDesktopLyric() {
    const api = window.electronAPI;
    if (!api) return;
    const revision = ++windowRevision;
    const open = !isDesktopLyricOpen.value;
    try {
        const result = await (open ? api.createLyricWindow() : api.closeLyricWindow());
        if (revision === windowRevision && result?.success) isDesktopLyricOpen.value = open;
    } catch (error) {
        console.warn('切换桌面歌词窗口失败:', error);
    }
}

export function initDesktopLyric() {
    const api = window.electronAPI;
    if (bridge || !api) return;
    bridge = effectScope();
    const revision = ++windowRevision;
    api.isLyricWindowVisible().then(visible => {
        if (revision === windowRevision) isDesktopLyricOpen.value = visible;
    }).catch(error => console.warn('读取桌面歌词窗口状态失败:', error));

    bridge.run(() => {
        const removeClosedListener = api.onDesktopLyricClosed(() => {
            windowRevision++;
            isDesktopLyricOpen.value = false;
        });
        onScopeDispose(() => removeClosedListener?.());
        watch(isDesktopLyricOpen, (open, _, onCleanup) => {
            if (!open) return;
            const scope = effectScope();
            scope.run(syncOpenWindow);
            onCleanup(() => scope.stop());
        }, { immediate: true });
    });
}

export function destroyDesktopLyric() {
    windowRevision++;
    bridge?.stop();
    bridge = null;
}
