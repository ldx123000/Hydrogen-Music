const subscriptionId = item => item?.vid ?? item?.rid ?? item?.id

// 各收藏接口可能限制实际页大小。offset 按原始返回条数推进，重复页不再继续请求。
export async function loadLibraryPages(fetchPage, isActive, { limit = 100, getId = subscriptionId } = {}) {
    const list = []
    const seen = new Set()
    let offset = 0
    while (isActive()) {
        const result = await fetchPage({ limit, offset })
        if (!isActive()) return null
        const page = result?.playlist ?? result?.djRadios ?? result?.data ?? result?.radios
        if (!Array.isArray(page) || (result.code != null && result.code != 200)) throw new Error('未获取到音乐库列表')
        const previousLength = list.length
        for (const item of page) {
            const id = getId(item)
            if (id == null || seen.has(String(id))) continue
            seen.add(String(id))
            list.push(item)
        }
        if (list.length === previousLength) break

        offset += page.length
        const more = result.more ?? result.hasMore
        if (more === false) break
        if (more == null && (result.count != null ? offset >= result.count : page.length < limit)) break
    }
    return list
}
