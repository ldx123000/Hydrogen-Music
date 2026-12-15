import { usePlayerStore } from '../store/playerStore'
import { useLocalStore } from '../store/localStore'
import { useUserStore } from '../store/userStore'
import { storeToRefs } from 'pinia'
import { getPreferredQuality } from './quality'
import { localAssets } from './player/playbackCache'
import { initializeCurrentAccountSession } from './accountSession'
import { hasStoredBiliSession, migrateLegacyBiliSession } from './biliSession'
import { migrateLegacyAuthSession } from './authority'
import { getCachedSettingsSnapshot, getSettingsSnapshot, setCachedSettingsSnapshot } from './settingsSnapshot'
import { initPlayerExternalBridge, loadLastSong } from './player/lazy'
import { applyCustomFontStyle, syncDesktopLyricCustomFont } from './setFont'
import { resolveSystemFontOptionAsync, resolveSystemFontValueAsync } from './fontResolver'
import { resolveInitialHifiOutputMode } from './hifiOutputModeMigration'
import settingsSchema from '../shared/settingsSchema.js'

const { normalizeSettings } = settingsSchema

const playerStore = usePlayerStore()
const { quality, lyricSize, tlyricSize, rlyricSize, lyricInterludeTime, searchAssistLimit, showSongTranslation, gaplessPlayback, audioVisualizer, localHifiOutput, localHifiOutputMode, localHifiMpvPath, localHifiAudioDevice } = storeToRefs(playerStore)
const localStore = useLocalStore()
const userStore = useUserStore()

let baseInitPromise = null
let deferredInitPromise = null
let deferredInitScheduled = false
let customFontResolveToken = 0

function scanMusicDeferred(options) {
    void import('./locaMusic')
        .then(({ scanMusic }) => scanMusic(options))
        .catch(error => {
            console.error('本地音乐扫描模块加载失败:', error)
        })
}

const idle = typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function'
    ? callback => window.requestIdleCallback(callback, { timeout: 1000 })
    : callback => setTimeout(() => callback({ didTimeout: false, timeRemaining: () => 0 }), 500)

function applyLocalSettings(settings, { hydrateLocalMusic = false } = {}) {
    const { downloadFolder, localFolder } = settings.local
    const previous = localStore.localFolderSettings
    const downloadChanged = localStore.downloadedFolderSettings !== downloadFolder
    const localChanged = previous.length !== localFolder.length || previous.some((dir, i) => dir !== localFolder[i])

    // 启动时沿用磁盘缓存。只有已配置的目录被替换或移除，才需要取消旧扫描。
    if (downloadChanged || localChanged) localAssets.clear()
    if (downloadChanged && localStore.downloadedFolderSettings) {
        localStore.downloadedMusicFolder = null
        localStore.updateLookupIndex('downloaded')
        windowApi.clearLocalMusicData('downloaded')
    }
    if (localChanged && previous.length) {
        localStore.localMusicFolder = null
        localStore.localMusicClassify = null
        localStore.updateLookupIndex('local')
        windowApi.clearLocalMusicData('local')
    }
    localStore.downloadedFolderSettings = downloadFolder
    localStore.localFolderSettings = localFolder
    localStore.quitApp = settings.other.quitApp

    if (!hydrateLocalMusic) return
    if (downloadFolder && !localStore.downloadedMusicFolder) {
        scanMusicDeferred({ type: 'downloaded', refresh: false })
    }
    if (localFolder.length && !localStore.localMusicFolder) {
        scanMusicDeferred({ type: 'local', refresh: false })
    }
}

export function applySettingsSnapshot(settings, options = {}) {
    if (!settings) return null

    const normalizedSettings = setCachedSettingsSnapshot(normalizeSettings(settings))
    quality.value = getPreferredQuality(normalizedSettings?.music?.level)
    lyricSize.value = normalizedSettings?.music?.lyricSize
    tlyricSize.value = normalizedSettings?.music?.tlyricSize
    rlyricSize.value = normalizedSettings?.music?.rlyricSize
    lyricInterludeTime.value = normalizedSettings?.music?.lyricInterlude
    searchAssistLimit.value = normalizedSettings?.music?.searchAssistLimit
    showSongTranslation.value = normalizedSettings?.music?.showSongTranslation !== false
    gaplessPlayback.value = normalizedSettings?.music?.gaplessPlayback === true
    audioVisualizer.value = normalizedSettings?.music?.audioVisualizer === true
    localHifiOutput.value = normalizedSettings?.music?.localHifiOutput === true
    localHifiOutputMode.value = resolveInitialHifiOutputMode(normalizedSettings?.music?.localHifiOutputMode)
    localHifiMpvPath.value = normalizedSettings?.music?.localHifiMpvPath || ''
    localHifiAudioDevice.value = normalizedSettings?.music?.localHifiAudioDevice || 'auto'
    applyCustomFontSetting(normalizedSettings)

    applyLocalSettings(normalizedSettings, options)
    return normalizedSettings
}

function persistResolvedCustomFont(settings, resolvedCustomFont, resolvedCustomFontLabel = '') {
    if (!settings || !resolvedCustomFont) return

    const previousOther = settings.other || {}
    const previousCustomFont = previousOther.customFont || ''
    const previousCustomFontLabel = previousOther.customFontLabel || ''
    const customFontLabel = resolvedCustomFontLabel || previousCustomFontLabel || previousCustomFont
    if (
        previousCustomFont === resolvedCustomFont
        && previousCustomFontLabel === customFontLabel
    ) return

    const nextSettings = normalizeSettings({
        ...settings,
        other: {
            ...previousOther,
            customFont: resolvedCustomFont,
            customFontLabel,
        },
    })

    setCachedSettingsSnapshot(nextSettings)
    try {
        if (typeof windowApi !== 'undefined') windowApi?.setSettings?.(JSON.stringify(nextSettings))
    } catch (_) {}
}

function applyCustomFontSetting(settings) {
    const customFont = settings?.other?.customFont
    const customFontLabel = settings?.other?.customFontLabel || ''
    const insertedFont = applyCustomFontStyle(customFont, customFontLabel)
    const token = ++customFontResolveToken

    if (!insertedFont) {
        syncDesktopLyricCustomFont('', '')
        return
    }

    const needsDisplayLabelResolve = !customFontLabel || customFontLabel === insertedFont
    const resolveFont = needsDisplayLabelResolve
        ? resolveSystemFontOptionAsync(insertedFont, customFontLabel || insertedFont)
        : resolveSystemFontValueAsync(insertedFont).then(value => ({ value, label: customFontLabel }))

    void resolveFont
        .then(({ value: resolvedFont, label: resolvedFontLabel }) => {
            if (token !== customFontResolveToken) return
            if (!resolvedFont) return

            applyCustomFontStyle(resolvedFont, resolvedFontLabel)
            syncDesktopLyricCustomFont(resolvedFont, resolvedFontLabel)
            persistResolvedCustomFont(getCachedSettingsSnapshot(), resolvedFont, resolvedFontLabel)
        })
        .catch(() => {})
}

function resetStartupPlayerState() {
    if (playerStore.listInfo && playerStore.listInfo.type === 'personalfm') {
        playerStore.listInfo = null
        playerStore.songList = null
        playerStore.currentIndex = 0
        playerStore.songId = null
    }
}

function scheduleSirenDurationPreload() {
    const enabled = () => userStore.sirenPage && !userStore.localOnlyMode
    if (!enabled()) return
    idle(async () => {
        try {
            if (!enabled()) return
            const { useSirenStore } = await import('../store/sirenStore')
            const sirenStore = useSirenStore()
            await sirenStore.preloadAllDurations(enabled)
        } catch (error) {
            console.warn('预加载塞壬时长失败:', error)
        }
    })
}

async function runBaseAppInit() {
    migrateLegacyAuthSession()
    migrateLegacyBiliSession()
    if (!hasStoredBiliSession() && userStore.biliUser) {
        userStore.clearBiliAccountState()
    }

    const [settings, downloadManager] = await Promise.all([
        getSettingsSnapshot(), import('./downloadManager'), initPlayerExternalBridge(),
    ])
    downloadManager.initDownloadManager()
    applySettingsSnapshot(settings, { hydrateLocalMusic: false })
    resetStartupPlayerState()
}

function ensureBaseAppInit() {
    if (!baseInitPromise) {
        baseInitPromise = runBaseAppInit().catch(error => {
            baseInitPromise = null
            throw error
        })
    }

    return baseInitPromise
}

async function runDeferredAppInit() {
    await ensureBaseAppInit()
    // 基础阶段已经应用过字体、音质和播放器选项，空闲时只启动目录加载。
    const settings = getCachedSettingsSnapshot()
    applyLocalSettings(settings, { hydrateLocalMusic: true })
    const mediaSessionReadyPromise = import('./mediaSession').then(({ initMediaSession }) => initMediaSession())
        .catch(error => console.warn('初始化系统媒体控制失败:', error))

    if (!userStore.localOnlyMode) {
        try {
            await initializeCurrentAccountSession()
        } catch (error) {
            console.error('用户信息加载失败:', error)
        }
    }

    await loadLastSong().catch(error => console.error('恢复上次播放失败:', error))
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('listenTogether:startup-ready'))

    scheduleSirenDurationPreload()
    await mediaSessionReadyPromise
    return settings
}

export function ensureDeferredAppInit() {
    if (!deferredInitPromise) {
        deferredInitPromise = runDeferredAppInit().catch(error => {
            deferredInitPromise = null
            throw error
        })
    }

    return deferredInitPromise
}

export function scheduleDeferredAppInit() {
    if (deferredInitScheduled) return
    deferredInitScheduled = true

    idle(() => {
        void ensureDeferredAppInit()
    })
}

export const init = async () => {
    await ensureBaseAppInit()
    scheduleDeferredAppInit()
}
