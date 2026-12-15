export function parseCookieString(value) {
    const cookies = new Map()
    for (const part of String(value || '').split(';')) {
        const separator = part.indexOf('=')
        if (separator <= 0) continue
        const name = part.slice(0, separator).trim()
        const content = part.slice(separator + 1).trim()
        if (name && content) cookies.set(name, content)
    }
    return cookies
}

export function mergeCookieStrings(...sources) {
    const cookies = new Map()
    for (const source of sources) {
        for (const [name, value] of parseCookieString(source)) cookies.set(name, value)
    }
    return Array.from(cookies, ([key, value]) => `${key}=${value}`).join('; ')
}
