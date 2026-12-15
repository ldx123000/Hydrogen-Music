function pickSettings(source, fields) {
    const settings = {}
    for (const key of fields) {
        const value = source[key]
        if (value != null) settings[key] = value
    }
    return settings
}

// 在 Pinia 插件的作用域里使用各端自己的 Vue watch，随 store.$dispose() 一起释放。
export function persistSelectedFields(store, fields, watch, migrate) {
    if (!fields || typeof localStorage === 'undefined') return

    let lastSaved

    function hydrate(startup) {
        let saved
        try {
            lastSaved = localStorage.getItem(store.$id)
            if (!lastSaved) return
            saved = JSON.parse(lastSaved)
        } catch (error) {
            console.warn('读取本地设置失败:', store.$id, error)
            return
        }
        if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return

        const settings = pickSettings(saved, fields)
        migrate?.(settings, saved, startup)
        store.$patch(settings)
    }

    function save(value) {
        if (value === lastSaved) return
        try {
            localStorage.setItem(store.$id, value)
            lastSaved = value
        } catch (error) {
            console.warn('保存本地设置失败:', store.$id, error)
        }
    }

    hydrate(true)

    // 序列化时只收集选中字段及其嵌套值的依赖，避免 $subscribe 遍历整个播放队列。
    const serialize = () => JSON.stringify(pickSettings(store, fields))
    watch(serialize, save)
    return { $persist: () => save(serialize()), $hydrate: () => hydrate(false) }
}
