const fs = require('fs')
const os = require('os')
const net = require('net')
const path = require('path')
const { spawn } = require('child_process')
const {
    buildMpvSpawnOptions,
    buildPlatformAudioArgs,
    formatMpvExitMessage,
    normalizeMode,
    normalizeText,
    normalizeVolume,
    resolveMpvExecutable,
} = require('./mpvLocator')

const CONNECT_TIMEOUT_MS = 5000
const COMMAND_TIMEOUT_MS = 3000
const STOP_GRACE_TIMEOUT_MS = 600
const POSITION_EMIT_THROTTLE_MS = 120

function createIpcPath(sessionId) {
    const token = `${process.pid}-${sessionId}-${Date.now()}`
    if (process.platform === 'win32') return `\\\\.\\pipe\\hydrogen-music-mpv-${token}`
    return path.join(os.tmpdir(), `hydrogen-music-mpv-${token}.sock`)
}

function buildMpvArgs(filePath, ipcPath, config = {}) {
    const mode = normalizeMode(config.mode)
    const device = normalizeText(config.audioDevice)
    const args = [
        '--no-config',
        '--idle=no',
        '--terminal=no',
        '--force-window=no',
        '--vid=no',
        '--audio-display=no',
        '--keep-open=no',
        '--gapless-audio=no',
        '--resume-playback=no',
        '--save-position-on-quit=no',
        '--speed=1',
        '--audio-pitch-correction=yes',
        '--video-sync=audio',
        '--autosync=0',
        '--audio-delay=0',
        '--hr-seek=yes',
        `--input-ipc-server=${ipcPath}`,
        `--volume=${normalizeVolume(config.volume)}`,
        '--pause=yes',
        ...buildPlatformAudioArgs(mode),
    ]

    if (device && device !== 'auto') args.push(`--audio-device=${device}`)
    args.push(filePath)
    return args
}

function createMpvSessionController({
    getApp,
    getWindow,
    normalizeAllowedMediaPath,
    spawnProcess = spawn,
    resolveExecutable = resolveMpvExecutable,
} = {}) {
    let currentSession = null
    let sessionSeed = 0
    let startToken = 0

    function sendToRenderer(payload) {
        const win = getWindow?.()
        if (!win || win.isDestroyed?.()) return
        if (!win.webContents || win.webContents.isDestroyed?.()) return
        win.webContents.send('hifi-output:event', payload)
    }

    function emitSessionEvent(session, payload) {
        if (!session) return
        sendToRenderer({
            sessionId: session.id,
            backend: 'mpv',
            ...payload,
            state: {
                ...session.state,
                ...(payload.state && typeof payload.state === 'object' ? payload.state : {}),
            },
        })
    }

    function emitSessionExitOnce(session, extra = {}) {
        if (!session || session.exitEmitted) return
        session.exitEmitted = true
        emitSessionEvent(session, { type: 'exit', ...extra })
    }

    function appendLog(session, text) {
        const value = normalizeText(text)
        if (!value) return
        session.logs.push(value)
        if (session.logs.length > 20) session.logs.shift()
    }

    function rejectPendingCommands(session, error) {
        session.pendingCommands.forEach(pending => {
            clearTimeout(pending.timer)
            pending.reject(error)
        })
        session.pendingCommands.clear()
    }

    function cleanupSession(session, options = {}) {
        if (!session || session.cleanupStarted) return
        session.cleanupStarted = true

        rejectPendingCommands(session, new Error('mpv-session-closed'))

        if (session.socket) {
            try { session.socket.destroy() } catch (_) {}
            session.socket = null
        }

        if (process.platform !== 'win32' && session.ipcPath) {
            try { fs.unlinkSync(session.ipcPath) } catch (_) {}
        }

        const shouldKill = options.kill !== false
        if (shouldKill && session.process && !session.process.killed && !session.exited) {
            try { session.process.kill(options.signal) } catch (_) {}
        }
    }

    function waitForProcessExit(session, timeoutMs = STOP_GRACE_TIMEOUT_MS) {
        if (!session?.process || session.exited) return Promise.resolve()
        return new Promise(resolve => {
            let done = false
            const finish = () => {
                if (done) return
                done = true
                clearTimeout(timer)
                session.process?.removeListener?.('exit', finish)
                resolve()
            }
            const timer = setTimeout(() => {
                if (!session.exited && session.process && !session.process.killed) {
                    try { session.process.kill('SIGKILL') } catch (_) {}
                }
                finish()
            }, timeoutMs)
            timer.unref?.()
            session.process.once?.('exit', finish)
        })
    }

    function sendMpvCommand(session, command) {
        if (!session || !session.socket || session.socket.destroyed) {
            return Promise.reject(new Error('mpv-ipc-not-connected'))
        }

        session.requestId += 1
        const requestId = session.requestId
        const payload = `${JSON.stringify({ command, request_id: requestId })}\n`

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                session.pendingCommands.delete(requestId)
                reject(new Error('mpv-command-timeout'))
            }, COMMAND_TIMEOUT_MS)

            session.pendingCommands.set(requestId, { resolve, reject, timer })
            session.socket.write(payload, error => {
                if (!error) return
                clearTimeout(timer)
                session.pendingCommands.delete(requestId)
                reject(error)
            })
        })
    }

    async function stopActiveSession(options = {}) {
        const session = currentSession
        if (!session) return { ok: true }
        currentSession = null

        if (session.socket && !session.socket.destroyed) {
            await sendMpvCommand(session, ['quit']).catch(() => null)
        }
        await waitForProcessExit(session)
        cleanupSession(session, options)
        return { ok: true }
    }

    function stopActiveSessionSync() {
        const session = currentSession
        if (!session) return
        currentSession = null
        cleanupSession(session, { kill: true })
    }

    function handleCommandResponse(session, message) {
        if (!message || !message.request_id) return false
        const pending = session.pendingCommands.get(message.request_id)
        if (!pending) return true

        clearTimeout(pending.timer)
        session.pendingCommands.delete(message.request_id)
        if (message.error && message.error !== 'success') {
            const error = new Error(message.error)
            error.response = message
            pending.reject(error)
            return true
        }

        pending.resolve(message)
        return true
    }

    function setSessionPosition(session, value) {
        const position = Number(value)
        if (!Number.isFinite(position) || position < 0) return
        session.state.position = position
        const now = Date.now()
        if (now - session.lastPositionEmitAt < POSITION_EMIT_THROTTLE_MS) return
        session.lastPositionEmitAt = now
        emitSessionEvent(session, { type: 'state' })
    }

    function setSessionDuration(session, value) {
        const duration = Number(value)
        if (!Number.isFinite(duration) || duration <= 0) return
        session.state.duration = duration
        emitSessionEvent(session, { type: 'duration' })
    }

    function setSessionPaused(session, value) {
        const paused = value === true
        if (paused && session.suppressNextSeekPauseEvent) {
            session.suppressNextSeekPauseEvent = false
            return
        }
        if (session.state.paused === paused && session.state.loaded) return
        session.state.paused = paused
        session.lastPositionEmitAt = Date.now()
        emitSessionEvent(session, { type: paused ? 'pause' : 'play' })
    }

    function handlePropertyChange(session, message) {
        if (!message || message.event !== 'property-change') return false
        if (message.name === 'time-pos') setSessionPosition(session, message.data)
        else if (message.name === 'duration') setSessionDuration(session, message.data)
        else if (message.name === 'pause') setSessionPaused(session, message.data)
        else if (message.name === 'volume') {
            const volume = Number(message.data)
            if (Number.isFinite(volume)) session.state.volume = Math.max(0, Math.min(100, volume))
            emitSessionEvent(session, { type: 'state' })
        }
        return true
    }

    function handleMpvEvent(session, message) {
        if (handleCommandResponse(session, message)) return
        if (handlePropertyChange(session, message)) return

        if (message.event === 'file-loaded') {
            session.state.loaded = true
            if (!session.playRequested) session.state.paused = true
            emitSessionEvent(session, { type: 'load' })
            return
        }

        if (message.event === 'end-file') {
            if (message.reason === 'eof') {
                session.state.position = session.state.duration || session.state.position || 0
                emitSessionEvent(session, { type: 'end' })
            } else if (message.reason === 'error') {
                emitSessionEvent(session, { type: 'error', message: 'mpv-playback-error' })
            }
        }
    }

    function attachSocket(session, socket) {
        session.socket = socket
        socket.setEncoding('utf8')
        socket.on('data', chunk => {
            session.buffer += chunk
            let newlineIndex = session.buffer.indexOf('\n')
            while (newlineIndex >= 0) {
                const line = session.buffer.slice(0, newlineIndex).trim()
                session.buffer = session.buffer.slice(newlineIndex + 1)
                newlineIndex = session.buffer.indexOf('\n')
                if (!line) continue
                try {
                    handleMpvEvent(session, JSON.parse(line))
                } catch (error) {
                    appendLog(session, error.message)
                }
            }
        })
        socket.on('error', error => {
            appendLog(session, error.message)
            emitSessionEvent(session, { type: 'error', message: error.message })
        })
        socket.on('close', () => {
            if (currentSession === session) {
                emitSessionExitOnce(session)
            }
        })
    }

    function connectToMpv(session) {
        const startedAt = Date.now()

        return new Promise((resolve, reject) => {
            const tryConnect = () => {
                if (session.cleanupStarted || session.exited) {
                    reject(new Error(session.logs.slice(-1)[0] || 'mpv-exited-before-ipc-ready'))
                    return
                }
                if (Date.now() - startedAt > CONNECT_TIMEOUT_MS) {
                    reject(new Error(session.logs.slice(-1)[0] || 'mpv-ipc-timeout'))
                    return
                }

                const socket = net.createConnection(session.ipcPath)
                socket.once('connect', () => {
                    if (session.cleanupStarted || session.exited) {
                        try { socket.destroy() } catch (_) {}
                        reject(new Error('mpv-session-cancelled'))
                        return
                    }
                    attachSocket(session, socket)
                    resolve(socket)
                })
                socket.once('error', () => {
                    try { socket.destroy() } catch (_) {}
                    if (session.cleanupStarted || session.exited) {
                        reject(new Error(session.logs.slice(-1)[0] || 'mpv-exited-before-ipc-ready'))
                        return
                    }
                    setTimeout(tryConnect, 80)
                })
            }

            tryConnect()
        })
    }

    async function observePlaybackProperties(session) {
        const [, , , , duration] = await Promise.all([
            sendMpvCommand(session, ['observe_property', 1, 'time-pos']).catch(() => null),
            sendMpvCommand(session, ['observe_property', 2, 'duration']).catch(() => null),
            sendMpvCommand(session, ['observe_property', 3, 'pause']).catch(() => null),
            sendMpvCommand(session, ['observe_property', 4, 'volume']).catch(() => null),
            sendMpvCommand(session, ['get_property', 'duration']).catch(() => null),
        ])

        if (duration && Number.isFinite(Number(duration.data))) {
            session.state.duration = Number(duration.data)
        }
        session.state.loaded = true
    }

    async function startMpvSession(request = {}) {
        const token = ++startToken
        const playbackSource = await normalizeAllowedMediaPath(request.filePath)
        if (token !== startToken) return { ok: false, code: 'session-superseded' }
        if (!playbackSource) {
            return { ok: false, code: 'invalid-local-playback-source', message: 'HiFi 输出仅支持本地音乐文件' }
        }

        let resolvedMpv = null
        try {
            resolvedMpv = await resolveExecutable(request, { app: getApp?.(), extractBuiltin: true })
        } catch (error) {
            return { ok: false, code: 'mpv-extract-failed', message: error?.message || '内置 MPV 解压失败' }
        }
        if (token !== startToken) return { ok: false, code: 'session-superseded' }
        if (!resolvedMpv) {
            return { ok: false, code: 'mpv-not-found', message: '未找到 MPV 后端' }
        }

        await stopActiveSession()
        if (token !== startToken) return { ok: false, code: 'session-superseded' }

        const sessionId = ++sessionSeed
        const ipcPath = createIpcPath(sessionId)
        const args = buildMpvArgs(playbackSource, ipcPath, request)
        const child = spawnProcess(resolvedMpv.path, args, buildMpvSpawnOptions(resolvedMpv))

        const session = {
            id: sessionId,
            process: child,
            ipcPath,
            socket: null,
            requestId: 0,
            pendingCommands: new Map(),
            buffer: '',
            logs: [],
            exited: false,
            exitEmitted: false,
            cleanupStarted: false,
            playRequested: false,
            lastPositionEmitAt: 0,
            outputMode: normalizeMode(request.mode),
            sourceType: 'local',
            suppressNextSeekPauseEvent: false,
            state: {
                loaded: false,
                paused: true,
                position: 0,
                duration: 0,
                volume: normalizeVolume(request.volume),
            },
        }
        currentSession = session

        child.stdout?.on('data', data => appendLog(session, data.toString()))
        child.stderr?.on('data', data => appendLog(session, data.toString()))
        child.on('error', error => {
            appendLog(session, error.message)
            emitSessionEvent(session, { type: 'error', message: error.message })
        })
        child.on('exit', (code, signal) => {
            session.exited = true
            appendLog(session, formatMpvExitMessage(code, signal))
            cleanupSession(session, { kill: false })
            if (currentSession === session) {
                currentSession = null
                emitSessionExitOnce(session, { code, signal })
            }
        })

        try {
            await connectToMpv(session)
            if (token !== startToken || currentSession !== session) {
                cleanupSession(session)
                return { ok: false, code: 'session-superseded' }
            }
            await observePlaybackProperties(session)
            if (token !== startToken || currentSession !== session) {
                cleanupSession(session)
                return { ok: false, code: 'session-superseded' }
            }
            return {
                ok: true,
                sessionId,
                backend: 'mpv',
                mpvPath: resolvedMpv.path,
                source: resolvedMpv.source,
                state: session.state,
            }
        } catch (error) {
            if (currentSession === session) currentSession = null
            cleanupSession(session)
            return {
                ok: false,
                code: 'mpv-start-failed',
                message: error?.message || 'MPV 启动失败',
                logs: session.logs.slice(-5),
            }
        }
    }

    function getActiveSession(sessionId) {
        if (!currentSession) return null
        if (sessionId && currentSession.id !== sessionId) return null
        return currentSession
    }

    async function controlActiveSession(sessionId, command) {
        const session = getActiveSession(sessionId)
        if (!session) return { ok: false, code: 'session-not-found' }
        if (command[0] === 'set_property' && command[1] === 'pause') {
            session.playRequested = command[2] === false
            session.suppressNextSeekPauseEvent = false
        }
        await sendMpvCommand(session, command)
        return { ok: true, state: session.state }
    }

    async function seekActiveSession(sessionId, position) {
        const session = getActiveSession(sessionId)
        if (!session) return { ok: false, code: 'session-not-found' }

        if (session.outputMode !== 'exclusive') {
            await sendMpvCommand(session, ['seek', position, 'absolute+exact'])
            return { ok: true, state: session.state }
        }

        const shouldResume = session.state.paused !== true
        try {
            if (shouldResume) {
                session.suppressNextSeekPauseEvent = true
                await sendMpvCommand(session, ['set_property', 'pause', true])
            }

            // 先清理旧音频再定位，避免丢弃目标位置已经解码的采样。
            await sendMpvCommand(session, ['drop-buffers']).catch(() => null)
            await sendMpvCommand(session, ['ao-reload']).catch(() => null)
            await sendMpvCommand(session, ['seek', position, 'absolute+exact'])
            session.state.position = position
            session.lastPositionEmitAt = Date.now()
            emitSessionEvent(session, { type: 'state' })
        } finally {
            if (shouldResume && !session.exited) {
                // 拖动期间用户可能已手动暂停，不能用操作前的状态覆盖新指令。
                if (session.playRequested) {
                    await sendMpvCommand(session, ['set_property', 'pause', false]).catch(() => null)
                } else {
                    setSessionPaused(session, true)
                }
                session.suppressNextSeekPauseEvent = false
            }
        }

        return { ok: true, state: session.state }
    }

    return {
        controlActiveSession,
        getActiveSession,
        seekActiveSession,
        startMpvSession,
        stopActiveSession,
        stopActiveSessionSync,
    }
}

module.exports = {
    buildMpvArgs,
    createMpvSessionController,
}
