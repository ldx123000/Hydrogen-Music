import { Howl, Howler } from 'howler'

// Capacitor 允许无手势播放，浏览器预览仍需保留解锁逻辑。
if (globalThis.window?.Capacitor?.isNativePlatform?.()) Howler.autoUnlock = false

export { Howler, BackgroundHowl as Howl }
export const canFade = () => !globalThis.document?.hidden

// Android 使用与当前曲相同的 HTML5 流。整首解码为 PCM，尤其是无损音频，会耗尽 WebView 内存。
export function preloadAudio(url, { createPlaybackHowl }) {
    return createPlaybackHowl(url)
}

// Howler 2.x 用 setTimeout 派发事件，Android WebView 后台会延迟这些计时器。
// 保持回调异步，但使用微任务，让原生 ended 处理完停止状态后即可重播/切歌。
export class BackgroundHowl extends Howl {
    // 加载队列或 HTMLMediaElement.play() 尚未完成时，Howler 会把 pause 排在播放之后。
    hasPendingPlay() {
        return this._playLock || this._queue.some(task => task.event === 'play')
    }

    _emit(event, id, message) {
        const listeners = this['_on' + event]
        if (!Array.isArray(listeners)) return super._emit(event, id, message)

        for (const listener of [...listeners].reverse()) {
            if (listener.id && listener.id !== id && event !== 'load') continue

            queueMicrotask(() => listener.fn.call(this, id, message))
            if (listener.once) this.off(event, listener.fn, listener.id)
        }

        this._loadQueue(event)
        return this
    }
}
