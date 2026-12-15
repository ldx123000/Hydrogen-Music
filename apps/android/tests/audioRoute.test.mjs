import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

// 手动触发加载完成和 play() 完成，让断连精确发生在两个阶段之间。
class AudioDevice extends EventTarget {
    currentTime = 0
    duration = 90
    readyState = 4
    paused = true
    oncanplaythrough = null
    canPlayType() { return 'probably' }
    load() {}
    play() {
        this.paused = false
        return this.playPromise || Promise.resolve()
    }
    pause() { this.paused = true }
    ready() { this.dispatchEvent(new Event('canplaythrough')) }
}

test('Android 耳机断开', async t => {
    globalThis.Audio = AudioDevice
    const listeners = new Map()
    const states = []
    globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
    globalThis.window = Object.assign(new EventTarget(), {
        navigator: { userAgent: 'Android WebView test', appVersion: 'Android', platform: 'Linux' },
        localStorage, location: { protocol: 'https:', href: 'https://localhost/' }, setTimeout,
    })
    globalThis.androidBridge = {}
    globalThis.Capacitor = {
        PluginHeaders: [{
            name: 'MediaNotification',
            methods: [
                { name: 'addListener' },
                ...['show', 'hide', 'setPlaying', 'setProgress'].map(name => ({ name, rtype: 'promise' })),
            ],
        }],
        nativeCallback(plugin, method, { eventName }, callback) {
            listeners.set(eventName, callback)
            return eventName
        },
        nativePromise(plugin, method, data) {
            if (method === 'setPlaying') states.push(data.playing)
        },
    }
    t.after(() => {
        for (const key of ['Audio', 'window', 'windowApi', 'document', 'localStorage', 'androidBridge', 'Capacitor']) delete globalThis[key]
    })
    const server = await createServer({
        root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
        optimizeDeps: { noDiscovery: true },
        server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    })
    t.after(() => server.close())
    const { initNativeMediaNotification } = await server.ssrLoadModule('/src/utils/mediaSession.js')
    await initNativeMediaNotification()
    const { usePlayerStore } = await server.ssrLoadModule('/src/store/playerStore.js')
    const store = usePlayerStore()
    const player = await server.ssrLoadModule('/src/utils/player.js')
    globalThis.windowApi = window.windowApi
    globalThis.document = { hidden: false }
    const disconnect = listeners.get('audioBecomingNoisy')
    assert.ok(disconnect)
    const song = { id: 7, name: '测试', type: 'local', url: 'content://music/7', dt: 90000 }
    store.songList = [song]
    store.songId = song.id
    const flush = () => new Promise(resolve => setImmediate(resolve))
    t.afterEach(() => {
        store.currentMusic?.unload()
        store.currentMusic = null
        store.playing = false
    })

    await t.test('前后台均立即暂停并同步通知栏，重复断连不恢复，手动播放从原位置继续', async () => {
        player.play('music.mp3', true)
        const device = store.currentMusic._sounds[0]._node
        device.ready()
        await flush()
        device.currentTime = 23
        for (const hidden of [false, true]) {
            document.hidden = hidden
            assert.equal(store.playing, true)
            assert.equal(device.paused, false)
            await disconnect()
            assert.equal(device.paused, true)
            await disconnect()
            assert.equal(store.playing, false)
            assert.equal(store.progress, 23)
            assert.equal(store.songId, song.id)
            assert.equal(states.at(-1), false)
            player.startMusic()
            await flush()
            assert.equal(device.currentTime, 23)
        }
        document.hidden = false
        const fade = t.mock.method(store.currentMusic, 'fade')
        player.pauseMusic()
        assert.deepEqual(fade.mock.calls[0].arguments, [store.volume, 0, 200])
        assert.equal(device.paused, false)
        await disconnect()
        assert.equal(device.paused, true)
    })

    await t.test('切歌取址时断连，不再自动播放', async () => {
        const pending = player.getSongUrl(song.id, 0, true, true)
        await disconnect()
        await pending
        assert.equal(store.currentMusic, null)
        assert.equal(store.playing, false)
    })

    await t.test('取消加载队列中的自动播放，保留普通预载', async () => {
        for (const autoplay of [false, true]) {
            player.play('loading.mp3', autoplay)
            const howl = store.currentMusic
            const device = howl._sounds[0]._node
            assert.equal(howl.state(), 'loading')
            await disconnect()
            device.ready()
            await flush()
            assert.equal(howl.state(), autoplay ? 'unloaded' : 'loaded')
            assert.equal(device.paused, true)
            assert.equal(store.playing, false)
        }
    })

    await t.test('音频设备的 play 尚未返回时断连，延迟回调不能恢复播放', async () => {
        const pending = Promise.withResolvers()
        player.play('starting.mp3', true)
        const howl = store.currentMusic
        const device = howl._sounds[0]._node
        device.playPromise = pending.promise
        device.ready()
        assert.equal(device.paused, false)
        await disconnect()
        assert.equal(howl.state(), 'unloaded')
        pending.resolve()
        await flush()
        assert.equal(store.currentMusic, null)
        assert.equal(store.playing, false)
    })

    await t.test('交叉淡出时同时停止两首曲目，Web Audio 恢复后不自动出声', async () => {
        const resume = Promise.withResolvers()
        let activeSources = 0
        window.AudioContext = class {
            currentTime = 0
            state = 'running'
            resume() { return resume.promise }
            decodeAudioData() { return { duration: 90 } }
            createGain() {
                return {
                    gain: { value: 1, setValueAtTime() {}, cancelScheduledValues() {}, linearRampToValueAtTime() {} },
                    connect() {}, disconnect() {},
                }
            }
            createBufferSource() {
                return {
                    connect() {}, disconnect() {},
                    start() { activeSources++ },
                    stop() { activeSources-- },
                }
            }
        }
        window.requestIdleCallback = queueMicrotask
        windowApi.readLocalAudioBuffer = async () => new ArrayBuffer(8)
        const nextSong = { ...song, id: 8, url: 'content://music/8' }
        store.songList = [song, nextSong]
        store.gaplessPlayback = true
        player.play('first.mp3', true)
        const first = store.currentMusic
        const device = first._sounds[0]._node
        await flush()
        const next = await player.preloadGaplessSongPlayback(nextSong)
        assert.ok(next)
        device.ready()
        device.currentTime = 89.5
        await flush()
        assert.equal(store.songId, nextSong.id)
        assert.equal(device.paused, false)
        assert.equal(activeSources, 1)
        await disconnect()
        assert.equal(first.state(), 'unloaded')
        assert.equal(device.paused, true)
        assert.equal(activeSources, 0)
        assert.equal(store.playing, false)

        next.howl._context.state = 'suspended'
        const start = next.howl.play()
        await disconnect()
        resume.resolve()
        await start
        assert.equal(activeSources, 0)
        assert.equal(store.playing, false)
    })
})
