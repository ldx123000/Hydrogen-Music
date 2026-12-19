const fs = require('fs')
const fsp = fs.promises
const path = require('path')
const crypto = require('crypto')
const zlib = require('zlib')
const { promisify } = require('util')
const { execFile, spawn } = require('child_process')
const { isPathInsideDirectory } = require('../ipcHelpers')
const { normalizeLocalHifiOutputMode } = require('../../shared/settingsSchema.mjs')

const inflateRawAsync = promisify(zlib.inflateRaw)
const execFileAsync = promisify(execFile)

const MPV_EXECUTABLE = process.platform === 'win32' ? 'mpv.exe' : 'mpv'
const DEVICE_LIST_TIMEOUT_MS = 8000
const ZIP_EOCD_SIGNATURE = 0x06054b50
const ZIP_CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50
const ZIP_LOCAL_FILE_SIGNATURE = 0x04034b50

const archiveHashCache = new Map()
const pendingExtractions = new Map()

function normalizeText(value) {
    return typeof value === 'string' ? value.trim() : ''
}

function normalizeMode(value) {
    return normalizeLocalHifiOutputMode(value)
}

function normalizeVolume(value) {
    const volume = Number(value)
    if (!Number.isFinite(volume)) return 30
    return Math.max(0, Math.min(100, Math.round(volume * 100)))
}

function executableExists(filePath) {
    if (!filePath) return false
    try {
        return fs.statSync(filePath).isFile()
    } catch (_) {
        return false
    }
}

function directoryExists(directoryPath) {
    if (!directoryPath) return false
    try {
        return fs.statSync(directoryPath).isDirectory()
    } catch (_) {
        return false
    }
}

function uniquePaths(paths) {
    const seen = new Set()
    return paths.filter(candidate => {
        if (!candidate || seen.has(candidate)) return false
        seen.add(candidate)
        return true
    })
}

function getMpvResourceKeys(platform = process.platform, arch = process.arch) {
    const keys = []
    if (platform && arch) keys.push(`${platform}-${arch}`)
    if (platform) keys.push(platform)
    return Array.from(new Set(keys))
}

function findMpvExecutableInDirectory(directoryPath) {
    if (!directoryExists(directoryPath)) return ''

    const stack = [directoryPath]
    while (stack.length > 0) {
        const currentDirectory = stack.pop()
        let entries = []
        try {
            entries = fs.readdirSync(currentDirectory, { withFileTypes: true })
        } catch (_) {
            continue
        }

        for (const entry of entries) {
            const entryPath = path.join(currentDirectory, entry.name)
            if (entry.isDirectory()) {
                stack.push(entryPath)
                continue
            }
            if (entry.isFile() && entry.name === MPV_EXECUTABLE && executableExists(entryPath)) {
                return entryPath
            }
        }
    }

    return ''
}

function isSupportedMpvArchive(fileName) {
    const normalizedName = String(fileName || '').toLowerCase()
    return normalizedName.endsWith('.zip')
        || normalizedName.endsWith('.tar.gz')
        || normalizedName.endsWith('.tgz')
}

function findArchivesInDirectory(directoryPath) {
    if (!directoryExists(directoryPath)) return []
    try {
        return fs.readdirSync(directoryPath, { withFileTypes: true })
            .filter(entry => entry.isFile() && isSupportedMpvArchive(entry.name))
            .map(entry => path.join(directoryPath, entry.name))
    } catch (_) {
        return []
    }
}

function ensureExecutablePermission(filePath) {
    if (process.platform === 'win32' || !filePath) return
    try { fs.chmodSync(filePath, 0o755) } catch (_) {}
}

function findExecutableOnPath(executableName) {
    const pathEnv = process.env.PATH || ''
    const separator = process.platform === 'win32' ? ';' : ':'
    for (const rawSegment of pathEnv.split(separator)) {
        const segment = rawSegment.trim()
        if (!segment) continue
        const candidate = path.join(segment, executableName)
        if (executableExists(candidate)) return candidate
    }
    return ''
}

function getMpvResourceDirectories(app) {
    const candidates = []
    const resourceKeys = getMpvResourceKeys()
    const appendPlatformDirs = baseDirectory => {
        for (const key of resourceKeys) candidates.push(path.join(baseDirectory, key))
    }

    if (process.resourcesPath) appendPlatformDirs(path.join(process.resourcesPath, 'mpv'))
    try {
        const appPath = app?.getAppPath?.()
        if (appPath) appendPlatformDirs(path.join(appPath, 'resources', 'mpv'))
    } catch (_) {}
    appendPlatformDirs(path.resolve(process.cwd(), 'resources', 'mpv'))

    return uniquePaths(candidates)
}

function getBuiltinMpvArchivePath(app) {
    for (const directoryPath of getMpvResourceDirectories(app)) {
        const archives = findArchivesInDirectory(directoryPath)
        const found = archives.find(executableExists)
        if (found) return found
    }
    return ''
}

function computeArchiveHash(archivePath) {
    let stat
    try {
        stat = fs.statSync(archivePath)
    } catch (_) {
        return ''
    }
    const cacheKey = `${archivePath}|${stat.size}|${stat.mtimeMs}`
    const cached = archiveHashCache.get(cacheKey)
    if (cached) return cached

    // Fast path: reuse sibling .sha256 sidecar shipped alongside release artifacts.
    const sidecarPath = `${archivePath}.sha256`
    try {
        const raw = fs.readFileSync(sidecarPath, 'utf8').trim()
        const match = raw.match(/^([a-f0-9]{12,64})\b/i)
        if (match) {
            const digest = match[1].toLowerCase().slice(0, 12)
            archiveHashCache.set(cacheKey, digest)
            return digest
        }
    } catch (_) {}

    try {
        const digest = crypto
            .createHash('sha256')
            .update(fs.readFileSync(archivePath))
            .digest('hex')
            .slice(0, 12)
        archiveHashCache.set(cacheKey, digest)
        return digest
    } catch (_) {
        return ''
    }
}

function getExtractedBuiltinMpvDirectory(archivePath, app) {
    try {
        const userData = app?.getPath?.('userData')
        if (!userData || !archivePath) return ''
        const resourceKey = getMpvResourceKeys()[0] || process.platform || 'unknown'
        const archiveBaseName = path.basename(archivePath)
            .replace(/\.tar\.gz$/i, '')
            .replace(/\.tgz$/i, '')
            .replace(/\.zip$/i, '') || 'mpv'
        const archiveHash = computeArchiveHash(archivePath)
        if (!archiveHash) return ''
        return path.join(userData, 'mpv', resourceKey, `${archiveBaseName}-${archiveHash}`)
    } catch (_) {
        return ''
    }
}

function getExtractedBuiltinMpvPath(app, archivePath = getBuiltinMpvArchivePath(app)) {
    try {
        const userData = app?.getPath?.('userData')
        if (!userData) return ''

        if (archivePath) {
            const currentDestination = getExtractedBuiltinMpvDirectory(archivePath, app)
            return findMpvExecutableInDirectory(currentDestination) || ''
        }

        const extractedRoot = path.join(userData, 'mpv')
        for (const key of getMpvResourceKeys()) {
            const found = findMpvExecutableInDirectory(path.join(extractedRoot, key))
            if (found) return found
        }
        return ''
    } catch (_) {
        return ''
    }
}

function findZipEndOfCentralDirectory(buffer) {
    const searchStart = Math.max(0, buffer.length - 65557)
    for (let offset = buffer.length - 22; offset >= searchStart; offset -= 1) {
        if (buffer.readUInt32LE(offset) === ZIP_EOCD_SIGNATURE) return offset
    }
    return -1
}

async function extractZipArchive(archivePath, destinationPath) {
    const archive = await fsp.readFile(archivePath)
    const eocdOffset = findZipEndOfCentralDirectory(archive)
    if (eocdOffset < 0) throw new Error('zip-eocd-not-found')

    const entryCount = archive.readUInt16LE(eocdOffset + 10)
    const centralDirectoryOffset = archive.readUInt32LE(eocdOffset + 16)
    let cursor = centralDirectoryOffset

    await fsp.mkdir(destinationPath, { recursive: true })

    for (let i = 0; i < entryCount; i += 1) {
        if (archive.readUInt32LE(cursor) !== ZIP_CENTRAL_DIRECTORY_SIGNATURE) {
            throw new Error('zip-central-directory-invalid')
        }

        const compressionMethod = archive.readUInt16LE(cursor + 10)
        const compressedSize = archive.readUInt32LE(cursor + 20)
        const fileNameLength = archive.readUInt16LE(cursor + 28)
        const extraLength = archive.readUInt16LE(cursor + 30)
        const commentLength = archive.readUInt16LE(cursor + 32)
        const localHeaderOffset = archive.readUInt32LE(cursor + 42)
        const fileName = archive.toString('utf8', cursor + 46, cursor + 46 + fileNameLength).replace(/\\/g, '/')

        cursor += 46 + fileNameLength + extraLength + commentLength

        if (!fileName || fileName.endsWith('/')) continue

        const targetPath = path.resolve(destinationPath, fileName)
        if (!isPathInsideDirectory(destinationPath, targetPath)) {
            throw new Error('zip-entry-outside-target')
        }

        if (archive.readUInt32LE(localHeaderOffset) !== ZIP_LOCAL_FILE_SIGNATURE) {
            throw new Error('zip-local-file-invalid')
        }

        const localNameLength = archive.readUInt16LE(localHeaderOffset + 26)
        const localExtraLength = archive.readUInt16LE(localHeaderOffset + 28)
        const dataOffset = localHeaderOffset + 30 + localNameLength + localExtraLength
        const compressedData = archive.subarray(dataOffset, dataOffset + compressedSize)

        let fileData
        if (compressionMethod === 0) fileData = compressedData
        else if (compressionMethod === 8) fileData = await inflateRawAsync(compressedData)
        else throw new Error(`zip-compression-unsupported:${compressionMethod}`)

        await fsp.mkdir(path.dirname(targetPath), { recursive: true })
        await fsp.writeFile(targetPath, fileData)
    }
}

async function extractTarArchive(archivePath, destinationPath) {
    await fsp.mkdir(destinationPath, { recursive: true })
    await execFileAsync('tar', ['-xzf', archivePath, '-C', destinationPath], {
        windowsHide: true,
        encoding: 'utf8',
    })
}

async function extractMpvArchive(archivePath, destinationPath) {
    const normalizedArchivePath = String(archivePath || '').toLowerCase()
    if (normalizedArchivePath.endsWith('.zip')) {
        await extractZipArchive(archivePath, destinationPath)
        return
    }
    if (normalizedArchivePath.endsWith('.tar.gz') || normalizedArchivePath.endsWith('.tgz')) {
        await extractTarArchive(archivePath, destinationPath)
        return
    }
    throw new Error('mpv-archive-format-unsupported')
}

async function ensureBuiltinMpvExtracted(app, archivePath = getBuiltinMpvArchivePath(app)) {
    const extractedPath = getExtractedBuiltinMpvPath(app, archivePath)
    if (executableExists(extractedPath)) {
        return { path: extractedPath, source: 'builtin' }
    }

    const destinationPath = getExtractedBuiltinMpvDirectory(archivePath, app)
    if (!archivePath || !destinationPath) return null

    if (pendingExtractions.has(destinationPath)) {
        return pendingExtractions.get(destinationPath)
    }

    const task = (async () => {
        await fsp.rm(destinationPath, { recursive: true, force: true }).catch(() => {})
        await extractMpvArchive(archivePath, destinationPath)
        const nextExtractedPath = findMpvExecutableInDirectory(destinationPath)
        if (!executableExists(nextExtractedPath)) throw new Error('builtin-mpv-extract-failed')
        ensureExecutablePermission(nextExtractedPath)
        return { path: nextExtractedPath, source: 'builtin' }
    })().finally(() => {
        pendingExtractions.delete(destinationPath)
    })

    pendingExtractions.set(destinationPath, task)
    return task
}

function findUnpackedBuiltinMpv(app) {
    for (const directoryPath of getMpvResourceDirectories(app)) {
        const direct = path.join(directoryPath, MPV_EXECUTABLE)
        if (executableExists(direct)) return direct
        const nested = findMpvExecutableInDirectory(directoryPath)
        if (nested) return nested
    }
    return ''
}

async function resolveMpvExecutable(config = {}, options = {}) {
    const app = options.app || null
    const customPath = normalizeText(config.mpvPath)
    if (customPath && executableExists(customPath)) {
        return { path: path.resolve(customPath), source: 'custom' }
    }

    const envPath = normalizeText(process.env.HYDROGEN_MPV_PATH)
    if (envPath && executableExists(envPath)) {
        return { path: path.resolve(envPath), source: 'env' }
    }

    const archivePath = getBuiltinMpvArchivePath(app)
    const extractedPath = getExtractedBuiltinMpvPath(app, archivePath)
    if (extractedPath) {
        ensureExecutablePermission(extractedPath)
        return { path: path.resolve(extractedPath), source: 'builtin' }
    }

    const unpackedBuiltin = findUnpackedBuiltinMpv(app)
    if (unpackedBuiltin) {
        ensureExecutablePermission(unpackedBuiltin)
        return { path: path.resolve(unpackedBuiltin), source: 'builtin' }
    }

    if (archivePath) {
        if (options.extractBuiltin === true) {
            const extracted = await ensureBuiltinMpvExtracted(app, archivePath)
            if (extracted) return extracted
        } else {
            return {
                path: path.resolve(archivePath),
                source: 'builtin',
                needsExtract: true,
            }
        }
    }

    const pathMpv = findExecutableOnPath(MPV_EXECUTABLE)
    if (pathMpv) {
        return { path: path.resolve(pathMpv), source: 'path' }
    }

    return null
}

function getPlatformAudioBackend(platform = process.platform) {
    if (platform === 'win32') return { id: 'wasapi', label: 'WASAPI', ao: 'wasapi', supportsExclusive: true }
    if (platform === 'darwin') return { id: 'coreaudio', label: 'CoreAudio', ao: 'coreaudio', supportsExclusive: true }
    if (platform === 'linux') return { id: 'pipewire', label: 'PipeWire', ao: 'pipewire', supportsExclusive: true }
    return { id: 'default', label: '系统默认', ao: '', supportsExclusive: false }
}

function buildPlatformAudioArgs(mode, options = {}) {
    const normalizedMode = normalizeMode(mode)
    const backend = getPlatformAudioBackend()
    const args = []

    if (backend.ao) args.push(`--ao=${backend.ao}`)
    if (backend.supportsExclusive) {
        args.push(`--audio-exclusive=${normalizedMode === 'exclusive' ? 'yes' : 'no'}`)
    }
    if (options.includeBuffer !== false) {
        args.push(`--audio-buffer=${normalizedMode === 'exclusive' ? '0.5' : '0.1'}`)
    }

    return args
}

function isAppImagePath(filePath) {
    return process.platform === 'linux' && String(filePath || '').toLowerCase().endsWith('.appimage')
}

function buildMpvSpawnOptions(resolvedMpv, options = {}) {
    const spawnOptions = {
        windowsHide: true,
        stdio: options.stdio || ['ignore', 'pipe', 'pipe'],
    }

    if (isAppImagePath(resolvedMpv?.path)) {
        spawnOptions.env = {
            ...process.env,
            APPIMAGE_EXTRACT_AND_RUN: '1',
        }
    }

    if (resolvedMpv?.path && (process.platform === 'linux' || process.platform === 'darwin')) {
        const executableDir = path.dirname(resolvedMpv.path)
        const libsDir = path.join(executableDir, 'libs')
        const libraryPathKey = process.platform === 'darwin' ? 'DYLD_LIBRARY_PATH' : 'LD_LIBRARY_PATH'
        const existingLibraryPath = process.env[libraryPathKey] || ''
        spawnOptions.env = {
            ...process.env,
            ...(spawnOptions.env || {}),
            [libraryPathKey]: [libsDir, executableDir, existingLibraryPath].filter(Boolean).join(path.delimiter),
        }
    }

    return spawnOptions
}

function formatMpvExitMessage(code, signal) {
    if (process.platform === 'win32' && (code === -1073741515 || code === 3221225781)) {
        return 'MPV 启动失败：缺少 Windows 运行时 DLL，请重新下载最新的 Windows MPV artifact'
    }
    if (code !== null && code !== undefined) return `MPV 进程提前退出，退出码 ${code}`
    if (signal) return `MPV 进程提前退出，信号 ${signal}`
    return 'mpv-exited-before-ipc-ready'
}

async function getPublicState(config = {}, options = {}) {
    const resolved = await resolveMpvExecutable(config, options)
    const audioBackend = getPlatformAudioBackend()
    return {
        backend: 'mpv',
        available: !!resolved,
        mpvPath: resolved?.path || '',
        source: resolved?.source || '',
        platform: process.platform,
        audioBackend: audioBackend.id,
        audioBackendLabel: audioBackend.label,
        supportsExclusive: audioBackend.supportsExclusive,
        supportsWasapiExclusive: process.platform === 'win32',
    }
}

function parseAudioDevices(output) {
    const devices = []
    const seen = new Set()
    for (const line of String(output || '').split(/\r?\n/)) {
        const match = line.match(/^\s*'([^']+)'\s+\((.+)\)\s*$/)
        if (!match) continue
        const value = match[1]
        if (!value || seen.has(value)) continue
        seen.add(value)
        devices.push({
            value,
            label: match[2] || value,
        })
    }
    return devices
}

async function listMpvAudioDevices(config = {}, options = {}) {
    let resolvedMpv = null
    try {
        resolvedMpv = await resolveMpvExecutable(config, { ...options, extractBuiltin: true })
    } catch (error) {
        return { ok: false, code: 'mpv-extract-failed', message: error?.message || '内置 MPV 解压失败', devices: [] }
    }
    if (!resolvedMpv) {
        return { ok: false, code: 'mpv-not-found', devices: [] }
    }

    return new Promise(resolve => {
        const child = spawn(resolvedMpv.path, [
            '--no-config',
            ...buildPlatformAudioArgs(config.mode, { includeBuffer: false }),
            '--audio-device=help',
        ], buildMpvSpawnOptions(resolvedMpv))
        let output = ''
        let finished = false
        const finish = result => {
            if (finished) return
            finished = true
            clearTimeout(timer)
            resolve(result)
        }
        const timer = setTimeout(() => {
            try { child.kill() } catch (_) {}
            finish({ ok: false, code: 'device-list-timeout', devices: parseAudioDevices(output) })
        }, DEVICE_LIST_TIMEOUT_MS)

        child.stdout?.on('data', data => { output += data.toString() })
        child.stderr?.on('data', data => { output += data.toString() })
        child.on('error', error => {
            finish({ ok: false, code: 'mpv-device-list-failed', message: error.message, devices: [] })
        })
        // Listen to 'close' (not 'exit') so stdout/stderr streams have fully flushed.
        child.on('close', (code, signal) => {
            if (code && code !== 0) {
                finish({
                    ok: false,
                    code: 'mpv-device-list-failed',
                    message: formatMpvExitMessage(code, signal),
                    devices: parseAudioDevices(output),
                })
                return
            }

            finish({
                ok: true,
                backend: 'mpv',
                mpvPath: resolvedMpv.path,
                source: resolvedMpv.source,
                devices: parseAudioDevices(output),
            })
        })
    })
}

module.exports = {
    buildMpvSpawnOptions,
    buildPlatformAudioArgs,
    formatMpvExitMessage,
    getPublicState,
    listMpvAudioDevices,
    normalizeMode,
    normalizeText,
    normalizeVolume,
    parseAudioDevices,
    resolveMpvExecutable,
}
