const BASE64_LOG_MIN_LENGTH = 2048
const IMAGE_DATA_URL_PATTERN = /^data:image\/[^;,]+;base64,/i
const INLINE_IMAGE_DATA_URL_PATTERN = /data:image\/[^;,\s]+;base64,[A-Za-z0-9+/]+={0,2}/gi
const INLINE_BASE64_CHUNK_PATTERN = /[A-Za-z0-9+/]{2048,}={0,2}/g
const BASE64_TEXT_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/
const CONSOLE_METHODS = ['log', 'info', 'debug', 'warn', 'error']

function isBase64Text(text) {
    const trimmed = text.trim()
    if (trimmed.length < BASE64_LOG_MIN_LENGTH) return false
    const compact = trimmed.replace(/\s+/g, '')
    return compact.length >= BASE64_LOG_MIN_LENGTH
        && compact.length / Math.max(trimmed.length, 1) > 0.95
        && BASE64_TEXT_PATTERN.test(compact)
}

export function sanitizeString(value) {
    const text = String(value)
    // O(1) fast path for normal short log messages without data URLs.
    if (text.length < BASE64_LOG_MIN_LENGTH && !text.includes('data:image/') && !text.includes('DATA:IMAGE/')) {
        return value
    }

    const trimmed = text.trim()
    if (IMAGE_DATA_URL_PATTERN.test(trimmed)) {
        return `[omitted image data: ${text.length} chars]`
    }

    if (isBase64Text(text)) {
        return `[omitted base64 data: ${text.length} chars]`
    }

    let sanitized = text.replace(
        INLINE_IMAGE_DATA_URL_PATTERN,
        match => `[omitted image data: ${match.length} chars]`,
    )
    sanitized = sanitized.replace(
        INLINE_BASE64_CHUNK_PATTERN,
        match => `[omitted base64 data: ${match.length} chars]`,
    )

    return sanitized === text ? value : sanitized
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object') return false
    const proto = Object.getPrototypeOf(value)
    return proto === Object.prototype || proto === null
}

function isNodeBuffer(value) {
    return typeof Buffer !== 'undefined' && Buffer.isBuffer(value)
}

export function sanitizeLogValue(value, seen = new WeakSet()) {
    if (typeof value === 'string') return sanitizeString(value)
    if (!value || typeof value !== 'object') return value
    if (value instanceof Error) return value
    if (isNodeBuffer(value)) {
        return value.length >= BASE64_LOG_MIN_LENGTH ? `[Buffer ${value.length} bytes]` : value
    }
    if (seen.has(value)) return '[Circular]'

    seen.add(value)
    if (Array.isArray(value)) {
        let changed = false
        let next = null
        for (let i = 0; i < value.length; i++) {
            const item = value[i]
            const sanitized = sanitizeLogValue(item, seen)
            if (sanitized !== item) {
                if (!changed) {
                    changed = true
                    next = value.slice()
                }
                next[i] = sanitized
            }
        }
        return changed ? next : value
    }
    if (!isPlainObject(value)) return value

    const entries = Object.entries(value)
    let changed = false
    let next = null
    for (let i = 0; i < entries.length; i++) {
        const [key, item] = entries[i]
        const sanitized = sanitizeLogValue(item, seen)
        if (sanitized !== item) {
            if (!changed) {
                changed = true
                next = { ...value }
            }
            next[key] = sanitized
        }
    }
    return changed ? next : value
}

export function sanitizeLogArgs(args) {
    try {
        let changed = false
        let next = null
        for (let i = 0; i < args.length; i++) {
            const arg = args[i]
            const sanitized = sanitizeLogValue(arg)
            if (sanitized !== arg) {
                if (!changed) {
                    changed = true
                    next = args.slice()
                }
                next[i] = sanitized
            }
        }
        return changed ? next : args
    } catch (_) {
        return args
    }
}

export function installLogSanitizer() {
    if (console.__hydrogenMusicLogSanitizerInstalled) return

    Object.defineProperty(console, '__hydrogenMusicLogSanitizerInstalled', {
        value: true,
        enumerable: false,
    })

    for (const method of CONSOLE_METHODS) {
        const original = console[method]
        if (typeof original !== 'function') continue
        console[method] = (...args) => original.apply(console, sanitizeLogArgs(args))
    }
}

export default installLogSanitizer
