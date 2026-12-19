import { watch } from 'vue'
import { storeToRefs } from 'pinia'
import pinia from '../../store/pinia'
import { usePlayerStore } from '../../store/playerStore'
import { isRemoteNativeDurationMismatch, normalizePlaybackDuration, normalizePlaybackNumber } from './activationProgress.mjs'

const playerStore = usePlayerStore(pinia)
const { currentMusic, playing, progress, time } = storeToRefs(playerStore)

export const PLAYBACK_TICK_FAST_INTERVAL_MS = 200

let subscriberIdSeed = 0
let tickerTimer = null
let tickerInterval = 0
const subscribers = new Map()
const DEFAULT_PLAYBACK_TICK_INTERVAL_MS = 1000
const MIN_PLAYBACK_TICK_INTERVAL_MS = 25

function normalizeInterval(interval) {
    const parsedInterval = Number(interval)
    if (!Number.isFinite(parsedInterval) || parsedInterval <= 0) return DEFAULT_PLAYBACK_TICK_INTERVAL_MS
    return Math.max(MIN_PLAYBACK_TICK_INTERVAL_MS, Math.round(parsedInterval))
}

export function getSafeCurrentSeek() {
    try {
        const playback = currentMusic.value
        const seek = playback?.state?.() === 'loading' ? null : playback?.seek?.()
        if (Number.isFinite(seek)) return seek
    } catch (error) {
        console.warn('获取播放进度失败:', error)
    }
    return normalizePlaybackNumber(progress.value)
}

function createSnapshot() {
    const playback = currentMusic.value
    const expected = normalizePlaybackDuration(playback?.__hmExpectedDuration)
    const fallback = normalizePlaybackDuration(time.value)
    let nativeDuration = 0
    try {
        nativeDuration = normalizePlaybackDuration(playback?.duration?.())
    } catch (error) {
        console.warn('获取播放时长失败:', error)
    }
    let duration = fallback || expected
    if (playback?.__hmTrustNativeDuration) duration = nativeDuration || expected || fallback
    else if (isRemoteNativeDurationMismatch(nativeDuration, expected)) duration = Math.max(expected, fallback)
    else if (nativeDuration) duration = Math.max(nativeDuration, fallback)
    return { seek: getSafeCurrentSeek(), duration, nativeDuration, playing: !!playing.value }
}

function clearTicker() {
    if (!tickerTimer) return
    clearInterval(tickerTimer)
    tickerTimer = null
    tickerInterval = 0
}

function getDesiredTickerInterval() {
    if (!playing.value || subscribers.size === 0) return 0

    let nextInterval = DEFAULT_PLAYBACK_TICK_INTERVAL_MS
    subscribers.forEach(subscriber => {
        nextInterval = Math.min(nextInterval, subscriber.interval)
    })
    return nextInterval
}

function tick(force = false) {
    if (subscribers.size === 0) return

    const now = Date.now()
    let snapshot
    subscribers.forEach(subscriber => {
        if (!force && now - subscriber.lastRunAt < subscriber.interval) return
        snapshot ??= createSnapshot()
        runSubscriber(subscriber, snapshot, now)
    })
}

function runSubscriber(subscriber, snapshot = createSnapshot(), now = Date.now()) {
    subscriber.lastRunAt = now
    try {
        subscriber.callback(snapshot)
    } catch (error) {
        console.error('播放进度回调失败:', subscriber.id, error)
    }
}

function syncTicker() {
    const nextInterval = getDesiredTickerInterval()
    if (nextInterval === 0) {
        clearTicker()
        return
    }

    if (tickerTimer && tickerInterval === nextInterval) return

    clearTicker()
    tickerInterval = nextInterval
    tickerTimer = setInterval(() => {
        tick(false)
    }, nextInterval)
}

watch(
    () => playing.value,
    () => {
        syncTicker()
        if (playing.value) tick(true)
    },
    { immediate: true }
)

export function subscribePlaybackTick(callback, options = {}) {
    if (typeof callback !== 'function') return () => {}

    subscriberIdSeed += 1
    const subscriberId = options.id || `playback-ticker-${subscriberIdSeed}`
    const subscriber = {
        id: subscriberId,
        interval: normalizeInterval(options.interval),
        callback,
        lastRunAt: 0,
    }

    subscribers.set(subscriberId, subscriber)
    syncTicker()

    if (options.immediate !== false) {
        runSubscriber(subscriber)
    }

    return () => {
        if (subscribers.get(subscriberId) === subscriber) {
            subscribers.delete(subscriberId)
        }
        syncTicker()
    }
}

export function getPlaybackSnapshot() {
    return createSnapshot()
}
