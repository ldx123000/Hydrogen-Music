import { registerPlugin } from '@capacitor/core'
import { computed, watch } from 'vue'
import { storeToRefs } from 'pinia'
import pinia from '@shared/store/pinia'
import { usePlayerStore } from '@shared/store/playerStore'
import { getCurrentTrack, getArtistsForTrack, getArtworkForTrack } from '@shared/utils/mediaTrack'
import { getSongDisplayName } from '@shared/utils/songName'
import { getSongDurationSeconds } from '@shared/utils/player/activationProgress.mjs'
import { startMusic, pauseMusic, playNext, playLast, changeProgress } from '@shared/utils/player/lazy'

export function initNativeMediaNotification() {
    if (!windowApi.nativeMediaSession) return

    const media = registerPlugin('MediaNotification')
    const refs = storeToRefs(usePlayerStore(pinia))
    const { playing, songId, showSongTranslation, time, progress, localBase64Img } = refs
    const track = computed(() => getCurrentTrack(refs))
    const duration = computed(() => Math.round((Number(time.value) || getSongDurationSeconds(track.value)) * 1000))
    const reportError = error => console.warn('同步媒体通知失败', error)

    // WebView 不一定提供 Web Media Session，通知栏和锁屏通过原生插件共用同一条控制链。
    const actions = { play: startMusic, pause: pauseMusic, next: playNext, previous: playLast }
    const controls = media.addListener('mediaAction', ({ action, position }) => {
        if (action === 'seek' && Number.isFinite(position) && duration.value > 0) {
            return changeProgress(Math.max(0, Math.min(position, duration.value)) / 1000)
        }
        return actions[action]?.()
    })
    const noisy = media.addListener('audioBecomingNoisy', () => {
        if (playing.value || songId.value != null) return pauseMusic({ immediate: true })
    })

    let lastUpdate = 0
    let lastPosition = 0
    function sendProgress(force = false) {
        if (!track.value) return
        const position = Math.max(0, Math.round(progress.value * 1000))
        const now = Date.now()
        if (!force && (now - lastUpdate < 1000 || Math.abs(position - lastPosition) < 800)) return
        lastUpdate = now
        lastPosition = position
        void media.setProgress({ position, duration: duration.value }).catch(reportError)
    }

    const metadata = computed(() => {
        const song = track.value
        if (!song) return null
        return {
            mediaId: String(song.id ?? ''),
            title: getSongDisplayName(song, '', showSongTranslation.value) || song.name || '',
            artist: getArtistsForTrack(song).join(' / '),
            album: (song.al || song.album)?.name || '',
            coverUrl: getArtworkForTrack(song, localBase64Img.value)[0]?.src || '',
        }
    })
    watch(metadata, data => {
        if (!data) {
            void media.hide().catch(reportError)
            return
        }
        void media.show({ ...data, playing: playing.value, duration: duration.value }).catch(reportError)
        sendProgress(true)
    }, { immediate: true })
    watch(playing, value => {
        if (!track.value) return
        void media.setPlaying({ playing: value }).catch(reportError)
        sendProgress(true)
    })
    watch(progress, () => sendProgress())
    watch(duration, () => sendProgress(true))
    const seeked = () => sendProgress(true)
    window.addEventListener('mediaSession:seeked', seeked)
    return () => {
        window.removeEventListener('mediaSession:seeked', seeked)
        for (const handle of [controls, noisy]) void handle.then(listener => listener.remove()).catch(reportError)
    }
}
