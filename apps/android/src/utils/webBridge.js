// 必须在创建 store 和加载组件前注入。手机能力交给 Capacitor，预览模式使用浏览器 API。
import { Capacitor } from '@capacitor/core'
import { getLastPlaylist, saveLastPlaylist, saveLastPlaybackProgress } from './playlistStorage'
import { resolveLegacyMusicFolders, scanFolderUris } from './androidMusicFolders.mjs'
import { getDefaultSettings, normalizeSettings } from '@shared/shared/settingsSchema.js'
import { copyToClipboard } from '@shared/utils/clipboard'
import { timeTagSingle } from '@shared/shared/lrc.mjs'
import { buildDownloadLyrics } from '@shared/shared/downloadLyrics.mjs'

const nativeApp = typeof window !== 'undefined'
    && (window.__HM_APP__ === true || window.Capacitor?.isNativePlatform?.() === true)
// 内嵌服务仅监听 IPv4。预览时使用 Vite 的同源代理。
const ncmApiBase = nativeApp ? 'http://127.0.0.1:36531' : globalThis.window?.__HM_API_BASE__?.replace(/\/+$/, '') || '/api'

async function whenNcmApiReady() {
    if (!nativeApp) return { ready: true }
    // 内嵌 Node 先启动 API 再启动转发，首批请求共享一次探测。
    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
        const controller = new AbortController()
        const timer = setTimeout(() => controller.abort(), 1500)
        try {
            const response = await fetch(ncmApiBase + '/__hm_ready', { signal: controller.signal, cache: 'no-store' })
            if (response.status >= 200 && response.status < 500) return { ready: true }
        } catch {
            // 冷启动期间端口尚未监听。
        } finally {
            clearTimeout(timer)
        }
        await new Promise(resolve => setTimeout(resolve, 300))
    }
    return { ready: false, error: '内置音乐服务启动超时，请稍后重试' }
}

const SETTINGS_KEY = 'hm:web:settings'

export const isDesktopApp = typeof window !== 'undefined'
    && !!window.windowApi
    && typeof window.windowApi.requestNcmApi === 'function'

const noop = () => { }
const unsubscribeStub = () => noop
const resolved = value => Promise.resolve(value)

/* ==================================================================
   音乐下载（Android 原生插件 MusicDownload）
   ------------------------------------------------------------------
   桌面端下载由 Electron 主进程完成（download.js）。安卓上这里把原生插件的
   Capacitor 事件，转成分发到前端已有的 downloadNext / downloadProgress /
   downloadError 订阅上，downloadManager.js 的队列逻辑无需改动。
   ================================================================== */
function nativeMusicDownload() {
    try {
        const plugins = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins
        const plugin = plugins && plugins.MusicDownload
        return plugin && typeof plugin.download === 'function' ? plugin : null
    } catch (_) {
        return null
    }
}

const downloadSubscribers = { next: new Set(), progress: new Set(), error: new Set() }
let downloadNativeHooked = false

function ensureDownloadNativeHooks(plugin) {
    if (downloadNativeHooked || !plugin || typeof plugin.addListener !== 'function') return
    downloadNativeHooked = true
    try {
        plugin.addListener('downloadNext', () => emitDownload('next'))
        plugin.addListener('downloadProgress', payload => emitDownload('progress', payload))
        plugin.addListener('downloadError', payload => emitDownload('error', (payload && payload.code) || 'downloadFailed'))
    } catch (_) { }
}

function subscribeDownload(kind, callback) {
    if (typeof callback !== 'function') return unsubscribeStub
    ensureDownloadNativeHooks(nativeMusicDownload())
    const set = downloadSubscribers[kind]
    set.add(callback)
    return () => set.delete(callback)
}

function emitDownload(kind, payload) {
    downloadSubscribers[kind].forEach(callback => {
        try { callback(payload) } catch (_) { }
    })
}

/* ==================================================================
   本地音乐（Android 原生插件 LocalMusic）
   桌面端本地音乐靠 Electron 主进程直接读文件系统；安卓是分区存储，
   必须走 SAF。这里把原生插件的 Promise 接口，适配成前端已有的
   "事件订阅" 契约（scanLocalMusic 触发 → localMusicFiles / localMusicCount 回调），
   这样 locaMusic.js 的解析、分类、文件夹索引都能原样复用。
   ================================================================== */
function nativeLocalMusic() {
    try {
        const plugins = typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins
        const plugin = plugins && plugins.LocalMusic
        return plugin && typeof plugin.scan === 'function' ? plugin : null
    } catch (_) {
        return null
    }
}

const activeScans = new Map()
const localMusicSubscribers = { files: new Set(), count: new Set() }

function buildLocalMusicPayload(type, metadata, count, error) {
    return { type, count, dirTree: metadata, localFilesMetadata: metadata, error }
}

function subscribeLocalMusic(kind, callback) {
    if (typeof callback !== 'function') return unsubscribeStub
    const set = localMusicSubscribers[kind]
    set.add(callback)
    return () => set.delete(callback)
}

function emitLocalMusicCount(count) {
    localMusicSubscribers.count.forEach(callback => {
        // 与 preload 的事件签名保持一致：(event, count)
        try { callback({}, count) } catch (_) { }
    })
}

function emitLocalMusicFiles(payload) {
    localMusicSubscribers.files.forEach(callback => {
        try { callback({}, payload) } catch (_) { }
    })
}

/* ==================================================================
   本地音频的播放地址
   ------------------------------------------------------------------
   安卓上媒体是 content:// URI，而页面跑在 https://localhost（安全上下文），
   WebView **禁止从 https 页面加载 content:// 和 file://**：
       "Not allowed to load local resource: content://media/..."
   所以直接把 URI 交给 <audio>/Howler 会报
       MEDIA_ELEMENT_ERROR: Media load rejected by URL safety check

   正确做法是用 Capacitor 内置的 content 代理（Bridge.CAPACITOR_CONTENT_START）：
       content://media/external/audio/media/123
         → https://localhost/_capacitor_content_/media/external/audio/media/123
   它是同源 https，WebView 放行；真正的字节由 AndroidProtocolHandler
   用 ContentResolver 流式打开（AndroidProtocolHandler:openContentUrl）。

   期间试过两条弯路，都不可行，记在这里避免重蹈：
     · WebViewClient.shouldInterceptRequest 自建代理 —— 媒体请求会绕过它，根本不被调用
     · 原生读成 base64 再转 blob —— 无损文件太大，48MB 的 flac 直接 OOM
   ================================================================== */
export function resolveLocalAudioUrl(path) {
    if (!path) return ''
    if (path.startsWith('content://')) {
        return 'https://localhost/_capacitor_content_/' + path.slice('content://'.length)
    }
    return /^(file:|https?:|blob:)/.test(path) ? path : 'file://' + path
}

/**
 * 浏览器/手机端的第三方资源请求实现，对应 preload 的 windowApi.requestTrustedResource。
 *
 * 与 Electron 侧保持同样的调用契约：
 *   入参 { url, option: { method, params, headers, timeout, responseType } }
 *   responseType === 'text' 时返回字符串，否则返回解析后的对象/JSON
 *   非 2xx 一律抛错（错误信息沿用主进程的 'trusted-resource-request-failed ...' 格式）
 *
 * 塞壬唱片页面的全部接口（/albums、/album/:cid/detail、/song/:cid、歌词）都靠它。
 *
 * ⚠️ 为什么不能直接用 fetch：
 *   WebView 页面运行在 https://localhost，而塞壬接口在 monster-siren.hypergryph.com，
 *   是跨域请求。真机实测直接 fetch 报 "Failed to fetch"（该域名不带 CORS 头）。
 *   所以优先走 Capacitor 的 CapacitorHttp 插件（原生层发请求，不受同源策略限制），
 *   实测能正常拿到数据；只有在原生插件不可用时（例如手机浏览器形态）才退回 fetch。
 */
async function requestTrustedResourceViaFetch(request = {}) {
    const option = request && typeof request.option === 'object' && request.option !== null
        ? request.option
        : request
    const rawUrl = typeof request.url === 'string' ? request.url : ''

    if (!rawUrl) throw new Error('trusted-resource-request-failed url is empty')

    const method = String(option.method || 'GET').toUpperCase()
    const wantText = option.responseType === 'text'
    const timeout = Number(option.timeout)
    const headers = option.headers && typeof option.headers === 'object' ? option.headers : undefined

    // 拼 query（params 里值为 null/undefined 的跳过）
    const target = new URL(rawUrl, window.location.href)
    const params = option.params && typeof option.params === 'object' ? option.params : null
    if (params) {
        Object.entries(params).forEach(([key, value]) => {
            if (value === undefined || value === null) return
            target.searchParams.set(key, String(value))
        })
    }
    const url = target.toString()

    const nativeHttp = typeof window !== 'undefined'
        && window.Capacitor
        && window.Capacitor.Plugins
        && window.Capacitor.Plugins.CapacitorHttp

    // ---------- 首选：原生 HTTP（无同源限制） ----------
    if (nativeHttp) {
        let response
        try {
            response = await window.Capacitor.Plugins.CapacitorHttp.request({
                url,
                method,
                headers,
                // CapacitorHttp 自己按 dataType 处理；这里统一拿原始 body 再按需解析
                responseType: wantText ? 'text' : 'json',
                connectTimeout: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
                readTimeout: Number.isFinite(timeout) && timeout > 0 ? timeout : undefined,
            })
        } catch (error) {
            throw new Error(
                `trusted-resource-request-failed code=${(error && error.code) || 'NATIVE'}`
                + ` message=${(error && error.message) || error} url=${url}`,
            )
        }

        const status = Number(response && response.status) || 0
        if (status < 200 || status >= 300) {
            throw new Error(
                `trusted-resource-request-failed status=${status}`
                + ` statusText=${(response && response.statusText) || ''} url=${url}`,
            )
        }

        const data = response ? response.data : null
        if (wantText) return typeof data === 'string' ? data : JSON.stringify(data ?? '')
        if (typeof data === 'string') {
            // 原生层偶尔会把 JSON 以字符串返回，这里兜一层解析
            try { return JSON.parse(data) } catch (_) { return data }
        }
        return data
    }

    // ---------- 兜底：浏览器 fetch（仅在原生插件缺失时走到这里） ----------
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    let timer = null
    if (controller && Number.isFinite(timeout) && timeout > 0) {
        timer = setTimeout(() => controller.abort(), timeout)
    }

    let response
    try {
        response = await fetch(url, {
            method,
            headers,
            credentials: 'omit',
            signal: controller ? controller.signal : undefined,
        })
    } catch (error) {
        const message = error && error.name === 'AbortError'
            ? `trusted-resource-request-failed timeout code=ECONNABORTED url=${url}`
            : `trusted-resource-request-failed code=${(error && error.code) || 'NETWORK'} url=${url}`
        throw new Error(message)
    } finally {
        if (timer) clearTimeout(timer)
    }

    if (!response.ok) {
        throw new Error(
            `trusted-resource-request-failed status=${response.status}`
            + ` statusText=${response.statusText || ''} url=${url}`,
        )
    }

    return wantText ? response.text() : response.json()
}

function readJSON(key) {
    try {
        const raw = window.localStorage.getItem(key)
        if (!raw) return null
        return JSON.parse(raw)
    } catch (_) {
        return null
    }
}

function onWindowVisibilityChange(callback) {
    const update = () => callback(!document.hidden)
    document.addEventListener('visibilitychange', update)
    update()
    return () => document.removeEventListener('visibilitychange', update)
}

function onAppBackground(save) {
    const off = onWindowVisibilityChange(visible => { if (!visible) save() })
    window.addEventListener('pagehide', save)
    return () => {
        off()
        window.removeEventListener('pagehide', save)
    }
}

function readWebSettings() {
    const stored = readJSON(SETTINGS_KEY)
    if (!stored || typeof stored !== 'object') return getDefaultSettings()
    try {
        return normalizeSettings(stored)
    } catch (_) {
        return getDefaultSettings()
    }
}

async function readAndroidSettings() {
    const settings = readWebSettings()
    const local = settings.local
    const plugin = nativeLocalMusic()
    const needsGrant = value => value && !value.startsWith('content://')
    if (!plugin || !(needsGrant(local.downloadFolder) || local.localFolder.some(needsGrant))) return settings
    let folders
    try {
        ({ folders } = await plugin.getGrantedFolders())
    } catch (error) {
        console.warn('无法读取已授权的音乐目录', error)
        return settings
    }
    // A picker or settings save may have completed during the native query.
    const current = readWebSettings()
    const migrated = resolveLegacyMusicFolders(current.local, folders)
    if (current.local.downloadFolder !== migrated.downloadFolder ||
        current.local.localFolder.some((value, index) => value !== migrated.localFolder[index])) {
        current.local = migrated
        writeWebSettings(current)
    }
    return current
}

function writeWebSettings(payload) {
    const settings = normalizeSettings(typeof payload === 'string' ? JSON.parse(payload) : payload)
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings))
    return settings
}

async function getLocalMusicImage(uri) {
    const plugin = nativeLocalMusic()
    if (!plugin || !uri) return ''
    return (await plugin.getMusicImage({ uri })).dataUrl || ''
}

async function getLocalLyric(plugin, uri) {
    const { lyric } = await plugin.getMusicLyric({ uri }).catch(() => ({}))
    const sidecar = lyric?.trim() || ''
    if (timeTagSingle.test(sidecar)) return sidecar
    try {
        const { readEmbeddedLyric } = await import('./localLyrics')
        const embedded = await readEmbeddedLyric(plugin, uri)
        return timeTagSingle.test(embedded) ? embedded : sidecar || embedded
    } catch (error) {
        console.warn('读取内嵌歌词失败', error)
        return sidecar
    }
}

async function getLocalSongAssets(uri) {
    const plugin = nativeLocalMusic()
    if (!uri || !plugin) return null
    const [localCover, text] = await Promise.all([
        getLocalMusicImage(uri).catch(() => ''),
        getLocalLyric(plugin, uri),
    ])
    return { localCover, lyric: text ? { lrc: { lyric: text } } : null }
}

function createWindowApiStub() {
    return {
        // ---- 窗口控制：浏览器里没有原生窗口，直接忽略 ----
        windowMin: noop,
        windowMax: noop,
        windowClose: noop,
        getWindowMaximizedState: () => resolved(false),
        onWindowMaximizedChange: unsubscribeStub,
        onWindowVisibilityChange,

        // ---- 外链与剪贴板 ----
        toRegister: url => {
            try {
                if (url) window.open(url, '_blank', 'noopener,noreferrer')
            } catch (_) { }
        },
        copyTxt: copyToClipboard,
        openLocalFolder: noop,

        // ---- 退出流程 ----
        beforeQuit: unsubscribeStub,
        exitApp: noop,

        // ---- 下载 ----
        // Android 走原生 MusicDownload 插件（真实下载器 + 写到用户授权目录 + ID3 标签）。
        // 事件契约与桌面端 preload 一致：downloadNext / downloadProgress / downloadError，
        // 由下载队列 downloadManager.js 消费。
        getStorageSupport: async () => {
            const plugin = nativeMusicDownload()
            if (!plugin) return { publicDownloads: false }
            try {
                return await plugin.getStorageSupport()
            } catch (error) {
                console.warn('无法读取系统下载目录状态', error)
                return { publicDownloads: false }
            }
        },
        download: async file => {
            const plugin = nativeMusicDownload()
            try {
                if (!plugin) throw new Error('原生下载服务不可用')
                // 目录在派发前同步读取，避免暂停或取消先于 download 抵达原生端。
                const { local } = readWebSettings()
                const { lyrics, ...track } = file
                const lyricText = lyrics && (lyrics.lrc || lyrics.tlyric || lyrics.romalrc)
                    ? buildDownloadLyrics({ ...track, fileName: track.name, lyrics }) : null
                await plugin.download({
                    ...track,
                    lyrics: lyricText ? { lrc: lyricText.sidecar, embedded: lyricText.embedded } : null,
                    id: String(file.id ?? ''),
                    folder: local.downloadFolder,
                    createSongFolder: local.downloadCreateSongFolder === true,
                    saveLyricFile: local.downloadSaveLyricFile === true,
                })
            } catch (error) {
                console.warn('[download]', error)
                emitDownload('error', 'downloadFailed')
                emitDownload('next')
            }
        },
        downloadNext: callback => subscribeDownload('next', callback),
        downloadProgress: callback => subscribeDownload('progress', payload => callback({}, payload.percent)),
        downloadError: callback => subscribeDownload('error', callback),
        downloadPause: () => { const p = nativeMusicDownload(); if (p) p.pause().catch(() => {}) },
        downloadResume: () => { const p = nativeMusicDownload(); if (p) p.resume().catch(() => {}) },
        downloadCancel: () => { const p = nativeMusicDownload(); if (p) p.cancel().catch(() => {}) },
        downloadVideoProgress: unsubscribeStub,
        cancelDownloadMusicVideo: noop,

        // ---- 本地音乐 ----
        // Android 上没有文件系统直读权限，改为通过原生插件 LocalMusic（SAF）扫描：
        //   选目录 → 持久化授权 → DocumentsContract 递归 → MediaMetadataRetriever 读元数据
        // 事件接口（localMusicFiles / localMusicCount）保持同样的"订阅返回取消函数"契约，
        // 由下面的 emit 驱动，前端 locaMusic.js 不需要为安卓改写。
        scanLocalMusic: async params => {
            const plugin = nativeLocalMusic()
            if (!plugin) return
            const type = params?.type || 'local'
            if (!params?.refresh && activeScans.has(type)) return
            const request = {}
            activeScans.set(type, request)
            try {
                const { local } = await readAndroidSettings()
                if (activeScans.get(type) !== request) return
                const result = await plugin.scan({ type, folders: scanFolderUris(local, type) })
                if (activeScans.get(type) !== request) return
                const payload = buildLocalMusicPayload(type, result.metadata, result.count)
                payload.unavailable = result.unavailable || []
                emitLocalMusicCount(result.count)
                emitLocalMusicFiles(payload)
            } catch (error) {
                if (activeScans.get(type) === request) {
                    emitLocalMusicFiles(buildLocalMusicPayload(type, null, 0, String(error.message || error)))
                }
            } finally {
                if (activeScans.get(type) === request) activeScans.delete(type)
            }
        },
        localMusicFiles: callback => subscribeLocalMusic('files', callback),
        localMusicCount: callback => subscribeLocalMusic('count', callback),
        // 打开目录选择器（设置页「本地目录 → 添加」走这里）
        openDirectory: () => {
            const plugin = nativeLocalMusic()
            if (!plugin) return resolved(null)
            return plugin.pickFolder().then(result => (result && result.uri) || null).catch(() => null)
        },
        getLocalMusicImage,
        getLocalSongAssets,
        clearLocalMusicData: type => activeScans.delete(type),
        toFileUrl: resolveLocalAudioUrl,
        getAudioCoverFromFile: async file => {
            const { readUploadCover } = await import('./localLyrics')
            return readUploadCover(file)
        },

        // ---- 系统级控制（托盘 / 快捷键 / 媒体键）----
        playOrPauseMusic: unsubscribeStub,
        playOrPauseMusicCheck: noop,
        lastOrNextMusic: unsubscribeStub,
        changeMusicPlaymode: unsubscribeStub,
        changeTrayMusicPlaymode: noop,
        volumeUp: unsubscribeStub,
        volumeDown: unsubscribeStub,
        musicProcessControl: unsubscribeStub,
        hidePlayer: unsubscribeStub,
        registerShortcuts: noop,
        unregisterShortcuts: noop,
        setWindowTile: title => {
            try {
                if (title) document.title = String(title)
            } catch (_) { }
        },
        updatePlaylistStatus: noop,
        updateDockMenu: noop,
        lyricControl: unsubscribeStub,

        // ---- 设置：用 localStorage 持久化，保证设置页可用 ----
        getSettings: readAndroidSettings,
        setSettings: async payload => writeWebSettings(payload),
        getSystemFonts: () => resolved([]),
        openFile: () => resolved(null),

        // 原生媒体会话已接管通知栏和耳机按键时，不再注册 Web Media Session。
        nativeMediaSession: Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('MediaNotification'),
        defaultVolume: 0.7,
        getLastPlaylist,
        saveLastPlaylist,
        saveLastPlaybackProgress,
        onAppBackground,

        // ---- 音乐视频 / 第三方资源 ----
        // requestTrustedResource 在 Electron 里走主进程 IPC（绕开跨域/UA 限制）。
        // 手机端没有主进程，这里用 fetch 直连实现，让"塞壬唱片"这类第三方接口能用
        // （monster-siren.hypergryph.com 带 CORS 头，可以直接取）。
        // 注意：Electron 侧还有一层 host 白名单（ipcMain 的 trustedExternalFetchHosts），
        // 浏览器端没有等价的强制手段；调用方都是本工程自己的 api 模块，风险可控。
        requestTrustedResource: requestTrustedResourceViaFetch,
        getBiliVideo: () => resolved(null),
        musicVideoIsExists: () => resolved(false),
        clearUnusedVideo: () => resolved(false),
        deleteMusicVideo: () => resolved(false),
        getRemoteAudioMetadata: () => resolved(null),
        submitNcmClientLog: () => resolved(null),

        // ---- HiFi 输出：桌面独占能力 ----
        getHifiOutputState: () => resolved({ available: false, running: false, sessionId: null, position: 0, paused: false }),
        selectHifiOutputMpv: () => resolved(null),
        listHifiOutputDevices: () => resolved([]),
        startHifiOutput: () => resolved({ ok: false, error: 'unsupported-in-web' }),
        setHifiOutputPaused: () => resolved(false),
        seekHifiOutput: () => resolved(false),
        setHifiOutputVolume: () => resolved(false),
        setHifiOutputLoop: () => resolved(false),
        stopHifiOutput: () => resolved(false),
        onHifiOutputEvent: unsubscribeStub,

        // ---- 自动更新：浏览器里由用户手动刷新 ----
        checkUpdate: unsubscribeStub,
        manualUpdateAvailable: unsubscribeStub,
        updateNotAvailable: unsubscribeStub,
        updateDownloadProgress: unsubscribeStub,
        updateDownloaded: unsubscribeStub,
        updateError: unsubscribeStub,
        checkForUpdate: noop,
        downloadUpdate: noop,
        installUpdate: noop,
        cancelUpdate: noop,

        ncmApiBase,
        whenNcmApiReady,
        clearNcmApiCookies: () => {
            try {
                document.cookie = 'MUSIC_U=; Max-Age=0; path=/'
            } catch (_) { }
            return resolved(true)
        },
    }
}

function createElectronApiStub() {
    return {
        createLyricWindow: () => resolved(false),
        closeLyricWindow: () => resolved(false),
        setLyricWindowMovable: () => resolved(false),
        lyricWindowReady: noop,
        onLyricUpdate: unsubscribeStub,
        requestLyricData: noop,
        updateLyricData: noop,
        getCurrentLyricData: unsubscribeStub,
        sendCurrentLyricData: noop,
        isLyricWindowVisible: () => resolved(false),
        resizeWindow: () => resolved(false),
        notifyLyricWindowClosed: noop,
        onDesktopLyricClosed: unsubscribeStub,
        getLyricWindowBounds: () => resolved(null),
        moveLyricWindow: noop,
        moveLyricWindowBy: noop,
        moveLyricWindowTo: noop,
        setLyricWindowResizable: noop,
        getLyricWindowMinMax: () => resolved(null),
        setLyricWindowMinMax: noop,
        setLyricWindowAspectRatio: noop,
        getLyricWindowContentBounds: () => resolved(null),
        moveLyricWindowContentTo: noop,
    }
}

function createPlayerApiStub() {
    return {
        switchRepeatMode: noop,
        switchShuffle: noop,
        sendMetaData: noop,
        sendPlayerCurrentTrackTime: noop,
        onSetPosition: unsubscribeStub,
        onNext: unsubscribeStub,
        onPrevious: unsubscribeStub,
        onPlayM: unsubscribeStub,
        onPlayPause: unsubscribeStub,
        onPauseM: unsubscribeStub,
        onRepeat: unsubscribeStub,
        onShuffle: unsubscribeStub,
        setVolume: noop,
        onVolumeChanged: unsubscribeStub,
    }
}

function installWebBridge() {
    if (typeof window.windowApi === 'undefined') {
        window.windowApi = createWindowApiStub()
    }
    if (typeof window.electronAPI === 'undefined') {
        window.electronAPI = createElectronApiStub()
    }
    if (typeof window.playerApi === 'undefined') {
        window.playerApi = createPlayerApiStub()
    }
    // WindowControl 等组件会读取 window.process.platform
    if (typeof window.process === 'undefined') {
        window.process = { platform: 'web' }
    }

    // 供样式层区分「浏览器/手机」与「Electron 桌面端」
    try {
        document.documentElement.dataset.hmWeb = 'true'
    } catch (_) { }

    window.__hmWebBridgeInstalled = true
}

if (typeof window !== 'undefined' && !isDesktopApp) {
    installWebBridge()
}
