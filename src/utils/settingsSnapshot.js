let cachedSettings = null
let pendingRead = null

export function getCachedSettingsSnapshot() {
    return structuredClone(cachedSettings)
}

export function setCachedSettingsSnapshot(settings) {
    pendingRead = null
    cachedSettings = structuredClone(settings)
    return getCachedSettingsSnapshot()
}

export async function getSettingsSnapshot() {
    if (cachedSettings) return getCachedSettingsSnapshot()
    if (!pendingRead) {
        const request = windowApi.getSettings().then(settings => {
            // 读取期间用户可能已经保存了新设置。
            if (pendingRead === request) cachedSettings = settings
        }).finally(() => {
            if (pendingRead === request) pendingRead = null
        })
        pendingRead = request
    }
    await pendingRead
    return getCachedSettingsSnapshot()
}
