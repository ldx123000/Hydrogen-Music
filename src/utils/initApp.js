import { usePlayerStore } from '../store/playerStore'
import { useLocalStore } from '../store/localStore'
import { useUserStore } from '../store/userStore'
import { storeToRefs } from 'pinia'
import { getPreferredQuality } from './quality'
import { localAssets } from './player/playbackCache'
import { initializeCurrentAccountSession } from './accountSession'
import { clearAccountScopedState } from './accountState'
import { hasStoredBiliSession, migrateLegacyBiliSession } from './biliSession'
import { migrateLegacyAuthSession } from './authority'
import { noticeOpen } from './dialog'
import { registerRequestHandlers } from './request'
import { runIdleTask } from './player/idleTask'
import { getCachedSettingsSnapshot, getSettingsSnapshot, setCachedSettingsSnapshot } from './settingsSnapshot'
import { initPlayerExternalBridge, loadLastSong } from './player/lazy'
import { applyCustomFontStyle, syncDesktopLyricCustomFont } from './setFont'
import { resolveSystemFontOptionAsync, resolveSystemFontValueAsync } from './fontResolver'
import { resolveInitialHifiOutputMode } from './hifiOutputModeMigration'
import settingsSchema from '../shared/settingsSchema.js'

const { normalizeSettings } = settingsSchema

registerRequestHandlers({
    onAuthExpired: () => clearAccountScopedState({ clearSessionCookies: true }),
    onNotice: noticeOpen,
})

const playerStore = usePlayerStore()
const { quality, lyricSize, tlyricSize, rlyricSize, lyricInterludeTime, searchAssistLimit, showSongTranslation, gaplessPlayback, audioVisualizer, localHifiOutput, localHifiOutputMode, localHifiMpvPath, localHifiAudioDevice } = storeToRefs(playerStore)
const localStore = useLocalStore()
const userStore = useUserStore()

let baseInitPromise = null
let deferredInitPromise = null
let deferredInitScheduled = false
let customFontResolveToken = 0
let savedSettingsToApply = null

function scanMusicDeferred(options) {
    void import('./locaMusic')
        .then(({ scanMusic }) => scanMusic(options))
        .catch(error => {
            console.error('本地音乐扫描模块加载失败:', error)
        })
}

function applyLocalSettings(settings, { hydrateLocalMusic = false, silentScan = false } = {}) {
    const { downloadFolder, localFolder } = settings.local
    const previous = localStore.localFolderSettings
    const downloadChanged = localStore.downloadedFolderSettings !== downloadFolder
    const localChanged = previous.length !== localFolder.length || previous.some((dir, i) => dir !== localFolder[i])

    // 启动时沿用磁盘缓存。只有已配置的目录被替换或移除，才需要取消旧扫描。
    if (downloadChanged || localChanged) localAssets.clear()
    if (downloadChanged && localStore.canDownload) {
        localStore.downloadedMusicFolder = null
        localStore.updateLookupIndex('downloaded')
        windowApi.clearLocalMusicData('downloaded')
    }
    if (localChanged && previous.length) {
        localStore.localMusicFolder = null
        localStore.localMusicClassify = null
        localStore.updateLookupIndex('local')
        const keepCache = localFolder.some(folder => previous.includes(folder))
        windowApi.clearLocalMusicData('local', keepCache)
    }
    localStore.downloadedFolderSettings = downloadFolder
    localStore.localFolderSettings = localFolder
    localStore.quitApp = settings.other.quitApp

    if (!hydrateLocalMusic) return
    if (localStore.canDownload && !localStore.downloadedMusicFolder) {
        scanMusicDeferred({ type: 'downloaded', refresh: false, silent: silentScan })
    }
    if (localFolder.length && !localStore.localMusicFolder) {
        scanMusicDeferred({ type: 'local', refresh: false, silent: silentScan })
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

export async function saveSettingsSnapshot(settings) {
    // 主进程按顺序写入。连续保存只扫描一次，最后一次写入失败则应用上一次成功的配置。
    const token = ++customFontResolveToken
    let saved
    try {
        saved = await windowApi.setSettings(JSON.stringify(settings))
    } catch (error) {
        if (token === customFontResolveToken && savedSettingsToApply) {
            const previous = savedSettingsToApply
            savedSettingsToApply = null
            applySettingsSnapshot(previous, { hydrateLocalMusic: true, silentScan: true })
        }
        throw error
    }
    if (token !== customFontResolveToken) {
        savedSettingsToApply = saved
        return null
    }
    savedSettingsToApply = null
    return applySettingsSnapshot(saved, { hydrateLocalMusic: true })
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
    windowApi.setSettings(JSON.stringify(nextSettings)).catch(error => {
        console.warn('保存字体设置失败:', error)
    })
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

            const nextLabel = resolvedFontLabel || ''
            if (resolvedFont !== insertedFont || nextLabel !== customFontLabel) {
                applyCustomFontStyle(resolvedFont, nextLabel)
                persistResolvedCustomFont(getCachedSettingsSnapshot(), resolvedFont, nextLabel)
            }
            syncDesktopLyricCustomFont(resolvedFont, nextLabel)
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

async function runBaseAppInit() {
    migrateLegacyAuthSession()
    migrateLegacyBiliSession()
    if (!hasStoredBiliSession() && userStore.biliUser) {
        userStore.clearBiliAccountState()
    }

    const [settings, downloadManager, storage] = await Promise.all([
        getSettingsSnapshot(), import('./downloadManager'), windowApi.getStorageSupport?.(), initPlayerExternalBridge(),
    ])
    localStore.publicDownloads = storage?.publicDownloads === true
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
    const mediaSessionReadyPromise = windowApi.nativeMediaSession ? null : import('./mediaSession')
        .then(({ initMediaSession }) => initMediaSession())
        .catch(error => console.warn('初始化系统媒体控制失败:', error))

    const accountReady = userStore.localOnlyMode ? null : initializeCurrentAccountSession()
        .catch(error => console.error('用户信息加载失败:', error))
    await Promise.all([
        accountReady,
        loadLastSong(accountReady).catch(error => console.error('恢复上次播放失败:', error)),
    ])
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('listenTogether:startup-ready'))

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

    void runIdleTask(() => {
        void ensureDeferredAppInit()
    }, { timeout: 1000, fallbackDelay: 500 })
}

export const init = async () => {
    await ensureBaseAppInit()
    scheduleDeferredAppInit()
}
