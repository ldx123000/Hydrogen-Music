const path = require('path')

function parseUrlSafely(value) {
    try {
        return new URL(String(value || '').trim())
    } catch (_) {
        return null
    }
}

function isHttpUrl(urlObj) {
    return !!(urlObj && (urlObj.protocol === 'https:' || urlObj.protocol === 'http:'))
}

function isPrivateNetworkHost(hostname) {
    const normalizedHost = String(hostname || '')
        .trim()
        .toLowerCase()
        .replace(/\.$/, '')
        .replace(/^\[|\]$/g, '')

    if (!normalizedHost) return true
    if (normalizedHost === 'localhost' || normalizedHost.endsWith('.localhost') || normalizedHost.endsWith('.local')) return true
    if (normalizedHost.includes(':')) return true
    if (!normalizedHost.includes('.')) return true

    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(normalizedHost)) return false

    const octets = normalizedHost.split('.').map(part => Number.parseInt(part, 10))
    if (octets.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true

    const [first, second] = octets
    if (first === 0 || first === 10 || first === 127) return true
    if (first === 169 && second === 254) return true
    if (first === 172 && second >= 16 && second <= 31) return true
    if (first === 192 && second === 168) return true
    if (first === 100 && second >= 64 && second <= 127) return true
    if (first === 198 && (second === 18 || second === 19)) return true
    if (first >= 224) return true
    return false
}

function normalizeHttpMethod(value) {
    const method = String(value || 'get').trim().toLowerCase()
    return ['get', 'post'].includes(method) ? method : null
}

function normalizeTimeout(value) {
    const timeout = Number(value)
    if (!Number.isFinite(timeout) || timeout <= 0) return 10000
    return Math.min(Math.round(timeout), 2147483647)
}

function normalizePlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
    return value
}

function normalizeResponseType(value) {
    const normalized = String(value || '').trim().toLowerCase()
    return normalized === 'text' ? 'text' : 'json'
}

function isPathInsideDirectory(directoryPath, targetPath) {
    if (!directoryPath || !targetPath) return false
    const basePath = path.resolve(directoryPath)
    const resolvedTargetPath = path.resolve(targetPath)
    const relativePath = path.relative(basePath, resolvedTargetPath)
    return relativePath === '' || (!relativePath.startsWith('..') && !path.isAbsolute(relativePath))
}

function sanitizePathToken(value, fallback = 'unknown') {
    const normalized = String(value ?? '')
        .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80)
    if (!normalized || normalized === '.' || normalized === '..') return fallback
    return normalized
}

function toZeroCopyBuffer(data) {
    if (!data) return Buffer.alloc(0)
    if (Buffer.isBuffer(data)) return data
    if (ArrayBuffer.isView(data)) {
        return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
    }
    if (data instanceof ArrayBuffer) return Buffer.from(data)
    return Buffer.from(data)
}

function getBufferLength(data) {
    if (!data) return 0
    if (Buffer.isBuffer(data)) return data.length
    if (Number.isFinite(data.byteLength)) return data.byteLength
    return toZeroCopyBuffer(data).length
}

function getImageMime(format, data) {
    const normalizedFormat = String(format || '').split(';')[0].trim().toLowerCase()
    if (normalizedFormat === 'image/jpg') return 'image/jpeg'
    if (normalizedFormat.startsWith('image/')) return normalizedFormat

    const buf = toZeroCopyBuffer(data)
    if (buf.length > 12 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png'
    if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg'
    if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
    return 'image/jpeg'
}

function getImageMimeByPath(filePath) {
    const ext = (String(filePath || '').split('.').pop() || '').toLowerCase()
    if (ext === 'png') return 'image/png'
    if (ext === 'webp') return 'image/webp'
    return 'image/jpeg'
}

module.exports = {
    getBufferLength,
    getImageMime,
    getImageMimeByPath,
    isHttpUrl,
    isPrivateNetworkHost,
    isPathInsideDirectory,
    normalizeHttpMethod,
    normalizePlainObject,
    normalizeResponseType,
    normalizeTimeout,
    parseUrlSafely,
    sanitizePathToken,
    toZeroCopyBuffer,
}
