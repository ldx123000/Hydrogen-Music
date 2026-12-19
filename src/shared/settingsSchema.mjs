import settingsDefaults from './settingsDefaults.json' with { type: 'json' }

export const DEFAULT_MUSIC_LEVEL = settingsDefaults.defaultMusicLevel

export const MUSIC_LEVEL_OPTIONS = Object.freeze(settingsDefaults.musicLevelOptions.map(option => Object.freeze({ ...option })))

const AVAILABLE_MUSIC_LEVELS = new Set(MUSIC_LEVEL_OPTIONS.map(option => option.value))
const AVAILABLE_LOCAL_HIFI_OUTPUT_MODES = new Set(['shared', 'exclusive'])
const LEGACY_LOCAL_HIFI_OUTPUT_MODE_MAP = Object.freeze({
    auto: 'shared',
    'wasapi-shared': 'shared',
    'wasapi-exclusive': 'exclusive',
})
const DEFAULT_SETTINGS = Object.freeze(cloneSettingsObject(settingsDefaults.defaultSettings))

function cloneShortcuts(shortcuts) {
    return shortcuts.map(item => (item && typeof item === 'object' ? { ...item } : item))
}

function cloneSettingsObject(value) {
    const source = value && typeof value === 'object' ? value : {}
    return {
        ...source,
        music: source.music && typeof source.music === 'object' ? { ...source.music } : {},
        local: {
            ...(source.local && typeof source.local === 'object' ? source.local : {}),
            localFolder: Array.isArray(source.local?.localFolder) ? [...source.local.localFolder] : [],
        },
        shortcuts: Array.isArray(source.shortcuts) ? cloneShortcuts(source.shortcuts) : [],
        other: source.other && typeof source.other === 'object' ? { ...source.other } : {},
    }
}

export function getDefaultSettings() {
    return cloneSettingsObject(DEFAULT_SETTINGS)
}

export function normalizeSearchAssistLimit(value) {
    const num = Number.parseInt(value, 10)
    if (!Number.isFinite(num)) return DEFAULT_SETTINGS.music.searchAssistLimit
    return Math.max(1, num)
}

export function normalizeMusicLevel(level) {
    return AVAILABLE_MUSIC_LEVELS.has(level) ? level : DEFAULT_MUSIC_LEVEL
}

export function normalizeLocalHifiOutputMode(mode) {
    const value = typeof mode === 'string' ? mode.trim() : ''
    const migratedValue = LEGACY_LOCAL_HIFI_OUTPUT_MODE_MAP[value] || value
    return AVAILABLE_LOCAL_HIFI_OUTPUT_MODES.has(migratedValue) ? migratedValue : DEFAULT_SETTINGS.music.localHifiOutputMode
}

function normalizeCustomText(value, fallback) {
    if (typeof value !== 'string') return fallback
    return value.replace(/[\n\r\f]/g, ' ').trim().slice(0, 120)
}

function normalizeCustomLongText(value, fallback) {
    if (typeof value !== 'string') return fallback
    return value.replace(/[\n\r\f]/g, ' ').trim().slice(0, 260)
}

function normalizeOptionalPlainText(value, fallback = '') {
    if (typeof value !== 'string') return fallback
    return value.replace(/[\n\r\f]/g, ' ').trim()
}

function normalizeOptionalPathText(value) {
    if (typeof value !== 'string') return null
    const trimmedValue = value.trim()
    return trimmedValue || null
}

export function normalizeMusicSettings(music = {}) {
    const normalized = { ...music }
    normalized.searchAssistLimit = normalizeSearchAssistLimit(normalized.searchAssistLimit)
    normalized.level = normalizeMusicLevel(normalized.level)
    normalized.showSongTranslation = normalized.showSongTranslation !== false
    normalized.gaplessPlayback = normalized.gaplessPlayback === true
    normalized.audioVisualizer = normalized.audioVisualizer === true
    normalized.localHifiOutput = normalized.localHifiOutput === true
    normalized.localHifiOutputMode = normalizeLocalHifiOutputMode(normalized.localHifiOutputMode)
    normalized.localHifiMpvPath = normalizeOptionalPlainText(normalized.localHifiMpvPath, DEFAULT_SETTINGS.music.localHifiMpvPath)
    normalized.localHifiAudioDevice = normalizeCustomLongText(normalized.localHifiAudioDevice, DEFAULT_SETTINGS.music.localHifiAudioDevice) || 'auto'
    delete normalized.levelMigratedToLosslessV1
    return normalized
}

function normalizeOtherSettings(other = {}) {
    const normalized = { ...other }
    normalized.rememberWindowSize = normalized.rememberWindowSize === true
    normalized.customFont = normalizeCustomText(normalized.customFont, DEFAULT_SETTINGS.other.customFont)
    normalized.customFontLabel = normalizeCustomText(normalized.customFontLabel, DEFAULT_SETTINGS.other.customFontLabel)
    if (!normalized.customFont) normalized.customFontLabel = DEFAULT_SETTINGS.other.customFontLabel
    return normalized
}

export function normalizeSettings(settings = {}) {
    const defaults = getDefaultSettings()
    const source = settings && typeof settings === 'object' ? settings : {}
    const normalized = {
        ...defaults,
        ...source,
        music: normalizeMusicSettings({
            ...defaults.music,
            ...(source.music && typeof source.music === 'object' ? source.music : {}),
        }),
        local: {
            ...defaults.local,
            ...(source.local && typeof source.local === 'object' ? source.local : {}),
        },
        shortcuts: Array.isArray(source.shortcuts) ? cloneShortcuts(source.shortcuts) : defaults.shortcuts,
        other: normalizeOtherSettings({
            ...defaults.other,
            ...(source.other && typeof source.other === 'object' ? source.other : {}),
        }),
    }

    normalized.local.localFolder = Array.isArray(normalized.local.localFolder)
        ? Array.from(new Set(normalized.local.localFolder.map(normalizeOptionalPathText).filter(Boolean)))
        : []
    normalized.local.videoFolder = normalizeOptionalPathText(normalized.local.videoFolder)
    normalized.local.downloadFolder = normalizeOptionalPathText(normalized.local.downloadFolder)
    return normalized
}

export default {
    DEFAULT_MUSIC_LEVEL,
    MUSIC_LEVEL_OPTIONS,
    getDefaultSettings,
    normalizeLocalHifiOutputMode,
    normalizeMusicLevel,
    normalizeMusicSettings,
    normalizeSearchAssistLimit,
    normalizeSettings,
}
