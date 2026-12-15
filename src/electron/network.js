const axios = require('axios')
const { setTimeout: delay } = require('node:timers/promises')

const disallowedForwardHeaders = new Set(['host', 'connection', 'content-length'])
const trustedBiliResourceHeaderNames = new Set(['accept', 'accept-language', 'content-type', 'cookie', 'origin', 'referer', 'user-agent'])
const transientNetworkErrorCodes = new Set(['ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ENOTFOUND'])
const trustedResourceRetryDelays = Object.freeze([500])

const normalizeRequestHeaders = (headers, allowedHeaderNames = null) => {
    const result = {}
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return result

    Object.entries(headers).forEach(([name, value]) => {
        const normalizedName = String(name || '').trim()
        if (!normalizedName) return
        const normalizedNameLower = normalizedName.toLowerCase()
        if (disallowedForwardHeaders.has(normalizedNameLower)) return
        if (allowedHeaderNames && !allowedHeaderNames.has(normalizedNameLower)) return

        if (Array.isArray(value)) {
            const joinedValue = value.map(item => String(item)).join(', ').trim()
            if (joinedValue) result[normalizedName] = joinedValue
            return
        }

        if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
            result[normalizedName] = String(value)
        }
    })

    return result
}

const getResponseBodyMessage = data => {
    if (typeof data === 'string') return data
    if (!data || typeof data !== 'object') return ''
    return String(data.msg || data.message || data.error || '')
}

const getAxiosErrorMessage = error => {
    return getResponseBodyMessage(error?.response?.data) || String(error?.message || '')
}

const isTransientNetworkMessage = message => {
    return /timeout|timed\s*out|etimedout|econnaborted|econnreset|eai_again|enotfound|getaddrinfo|socket hang up|network/i.test(String(message || ''))
}

function retryable(response) {
    const status = Number(response?.status)
    return status === 408 || status === 429 || status >= 500
}

async function requestWithTransientRetry(config, retryDelays = []) {
    for (let attempt = 0; ; attempt++) {
        try {
            const response = await axios(config)
            if (attempt >= retryDelays.length || !retryable(response)) return response
        } catch (error) {
            const transient = transientNetworkErrorCodes.has(error.code)
                || retryable(error.response) || isTransientNetworkMessage(getAxiosErrorMessage(error))
            if (!transient || attempt >= retryDelays.length) throw error
        }
        await delay(retryDelays[attempt])
    }
}

module.exports = {
    normalizeRequestHeaders, getAxiosErrorMessage, requestWithTransientRetry,
    trustedBiliResourceHeaderNames, trustedResourceRetryDelays,
}
