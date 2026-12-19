const path = require('path')
const Store = require('electron-store').default

function readByPath(source, dottedKey) {
    if (!dottedKey) return source
    let current = source
    for (const part of String(dottedKey).split('.')) {
        if (current == null || typeof current !== 'object') return undefined
        current = current[part]
    }
    return current
}

function writeByPath(target, dottedKey, value) {
    const parts = String(dottedKey).split('.')
    let current = target
    for (let i = 0; i < parts.length - 1; i++) {
        const part = parts[i]
        if (!current[part] || typeof current[part] !== 'object') current[part] = {}
        current = current[part]
    }
    current[parts[parts.length - 1]] = value
}

/**
 * Wraps an electron-store instance with an in-memory cache so hot-path reads
 * avoid synchronous fs.readFileSync + JSON.parse on every IPC call.
 */
function createCachedSettingsStore(backingStore = new Store({ name: 'settings' })) {
    let loaded = false
    let cachedRoot = undefined
    let cachedRoots = null

    function ensureLoaded() {
        if (loaded) return
        cachedRoot = backingStore.get('settings')
        loaded = true
    }

    function invalidateDerived() {
        cachedRoots = null
    }

    return {
        get(key, defaultValue) {
            if (key === 'settings') {
                ensureLoaded()
                return cachedRoot !== undefined ? cachedRoot : defaultValue
            }
            if (typeof key === 'string' && key.startsWith('settings.')) {
                ensureLoaded()
                const value = readByPath(cachedRoot, key.slice('settings.'.length))
                return value !== undefined ? value : defaultValue
            }
            return backingStore.get(key, defaultValue)
        },
        set(key, value) {
            backingStore.set(key, value)
            if (key === 'settings') {
                cachedRoot = value
                loaded = true
                invalidateDerived()
                return
            }
            if (typeof key === 'string' && key.startsWith('settings.')) {
                ensureLoaded()
                if (!cachedRoot || typeof cachedRoot !== 'object') cachedRoot = {}
                writeByPath(cachedRoot, key.slice('settings.'.length), value)
                invalidateDerived()
            }
        },
        getConfiguredMediaRoots(getVideoStorageRoots) {
            if (cachedRoots) return cachedRoots
            ensureLoaded()
            const settings = cachedRoot || {}
            const roots = []
            if (settings?.local?.downloadFolder) roots.push(settings.local.downloadFolder)
            if (Array.isArray(settings?.local?.localFolder)) roots.push(...settings.local.localFolder)
            if (typeof getVideoStorageRoots === 'function') {
                roots.push(...getVideoStorageRoots(settings?.local?.videoFolder))
            }
            cachedRoots = roots
                .filter(root => typeof root === 'string' && root.trim())
                .map(root => path.resolve(root))
            return cachedRoots
        },
        invalidateCache() {
            loaded = false
            cachedRoot = undefined
            invalidateDerived()
        },
    }
}

let sharedSettingsStore = null

function getSharedSettingsStore() {
    if (!sharedSettingsStore) {
        sharedSettingsStore = createCachedSettingsStore()
    }
    return sharedSettingsStore
}

module.exports = {
    createCachedSettingsStore,
    getSharedSettingsStore,
}
