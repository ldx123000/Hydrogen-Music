// 同一键只保留最新请求。强制刷新后，旧请求的完成或失败都不能影响新值。
export function createRequestCache({ limit, ttl = Infinity, accept = value => value != null }) {
    const values = new Map()
    const pending = new Map()

    function get(key) {
        const entry = values.get(key)
        if (!entry) return
        if (Date.now() - entry.createdAt <= ttl) return entry.value
        values.delete(key)
    }

    function load(key, request, force = false) {
        if (!key) return request()
        if (force) {
            values.delete(key)
        } else {
            if (pending.has(key)) return pending.get(key)
            const value = get(key)
            if (value !== undefined) return Promise.resolve(value)
        }
        const task = request().then(value => {
            if (limit > 0 && pending.get(key) === task && accept(value)) {
                values.set(key, { value, createdAt: Date.now() })
                if (values.size > limit) values.delete(values.keys().next().value)
            }
            return value
        }).finally(() => {
            if (pending.get(key) === task) pending.delete(key)
        })
        pending.set(key, task)
        return task
    }

    function clear(key) {
        if (key !== undefined) {
            values.delete(key)
            pending.delete(key)
            return
        }
        values.clear()
        pending.clear()
    }

    return { get, load, clear }
}
