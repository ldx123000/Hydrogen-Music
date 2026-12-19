import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { createRequestCache } from '@shared/utils/requestCache.mjs'

// 部分 WebView 与网易云图片服务器建立 HTTPS 连接时会被重置。
// 只重试已失败的图片，沿用原地址、尺寸参数和系统证书校验。
export function installCoverRetry() {
    if (!Capacitor.isNativePlatform()) return
    const covers = createRequestCache({ limit: 24, ttl: 60000, accept: data => data.length < 64 * 1024 })
    const pending = new Map()
    let active = 0

    async function readCover(url) {
        const { status, headers, data } = await CapacitorHttp.get({
            url, responseType: 'arraybuffer', connectTimeout: 5000, readTimeout: 5000,
        })
        const type = (headers['Content-Type'] || headers['content-type'] || '').split(';')[0].trim()
        if (status !== 200 || !type.startsWith('image/') || !data) throw new Error('封面不可用')
        return `data:${type};base64,${data}`
    }

    // 滚动和切歌会复用图片元素，迟到的封面不能覆盖新地址。
    function drain() {
        while (active < 4 && pending.size) {
            const [image, url] = pending.entries().next().value
            pending.delete(image)
            if (!image.isConnected || image.src !== url) continue
            active++
            covers.load(url, () => readCover(url)).then(data => {
                if (image.src === url) image.src = data
            }, () => {
                // 让播放器继续尝试已有的备用封面。
                if (image.src === url) image.dispatchEvent(new Event('error'))
            }).finally(() => {
                active--
                drain()
            })
        }
    }

    document.addEventListener('error', event => {
        const image = event.target
        if (!event.isTrusted || !(image instanceof HTMLImageElement)) return
        const url = image.currentSrc
        if (url !== image.src || !/^https:\/\/p\d+\.music\.126\.net\//i.test(url)) return
        event.stopPropagation()
        pending.set(image, url)
        drain()
    }, true)
}
