import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'

test('下载和扫描按设置分开，同一目录的新扫描取代未完成的旧扫描', async t => {
    const download = 'content://provider/tree/17'
    const local = 'content://provider/tree/42'
    const downloads = []
    const scans = []
    const storage = new Map()
    const listeners = new Map()
    const plugins = {
        MusicDownload: {
            download: options => downloads.push(options),
            addListener: (name, fn) => listeners.set(name, fn),
        },
        LocalMusic: {
            scan: options => new Promise(resolve => scans.push({ options, resolve })),
        },
    }
    globalThis.window = {
        Capacitor: { Plugins: plugins },
        localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    }
    t.after(() => { delete globalThis.window })
    const server = await createServer({
        root: fileURLToPath(new URL('..', import.meta.url)), configFile: false,
        server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    })
    t.after(() => server.close())
    await server.ssrLoadModule('/src/utils/webBridge.js')
    const api = window.windowApi
    const results = []
    const progress = []
    api.localMusicFiles((_, files) => results.push(files))
    api.downloadProgress((_, percent) => progress.push(percent))
    api.setSettings({ local: { downloadFolder: download, localFolder: [local], downloadSaveLyricFile: true } })
    await api.download({ id: 1, name: '同名歌曲', url: 'test.mp3' })
    assert.equal(downloads[0].folder, download)
    assert.equal(downloads[0].saveLyricFile, true)
    listeners.get('downloadProgress')({ id: '1', percent: 50 })
    assert.deepEqual(progress, [50])

    const oldRequest = api.scanLocalMusic({ type: 'local' })
    await Promise.resolve()
    assert.deepEqual(scans[0].options.folders, [local])
    api.setSettings({ local: { downloadFolder: download, localFolder: [download, local] } })
    api.clearLocalMusicData('local')
    const freshRequest = api.scanLocalMusic({ type: 'local' })
    const downloadRequest = api.scanLocalMusic({ type: 'downloaded' })
    await Promise.resolve()
    assert.deepEqual(scans[1].options.folders, [download, local])
    assert.deepEqual(scans[2].options.folders, [download])
    scans[1].resolve({ count: 2, metadata: {}, unavailable: [local] })
    scans[2].resolve({ count: 1, metadata: {} })
    await Promise.all([freshRequest, downloadRequest])
    scans[0].resolve({ count: 99, metadata: {} })
    await oldRequest
    assert.deepEqual(results.map(result => [result.type, result.count]), [['local', 2], ['downloaded', 1]])
    assert.deepEqual(results[0].unavailable, [local])
})
