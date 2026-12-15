const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { PassThrough, Readable } = require('node:stream')
const axios = require('axios')
const { registerMusicVideoIpc } = require('../src/electron/ipc/musicVideoIpc')

async function setup(t) {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-video-'))
  t.after(() => fs.rm(folder, { recursive: true, force: true }))
  const cache = path.join(folder, 'HydrogenMusicVideoCache')
  const store = new Map()
  const events = new Map()
  const register = (name, fn) => events.set(name, fn)
  registerMusicVideoIpc({
    ipcMain: { on: register, handle: register },
    settingsStore: new Map([['settings.local.videoFolder', folder]]),
    musicVideoStore: store,
    win: { webContents: { send() {} }, setProgressBar() {} },
  })
  const call = (name, arg) => events.get(name)({}, arg)
  const request = {
    url: 'https://example.bilivideo.com/test',
    option: { params: { id: 12, cid: 91, quality: '高清 720P', timing: '[{"start":0}]' } },
  }
  return { call, folder, cache, store, request }
}

test('命中已有视频时直接恢复时间轴，清理仅处理专用目录中未关联的视频', async t => {
  const { call, folder, cache, store, request } = await setup(t)
  const legacy = path.join(folder, '91_720P.mp4')
  await fs.writeFile(legacy, 'legacy')
  await fs.mkdir(cache)
  await fs.writeFile(path.join(cache, 'untracked.mp4'), 'old')
  await fs.writeFile(path.join(cache, 'notes.txt'), 'notes')
  const get = t.mock.method(store, 'get')
  assert.equal(await call('get-bili-video', request), 'success')
  for (let i = 0; i < 10; i++) {
    const result = await call('music-video-isexists', { id: '12', method: 'verify' })
    assert.equal(result.data.path, legacy)
    assert.deepEqual(result.data.timing, [{ start: 0 }])
  }
  assert.equal(get.mock.callCount(), 1)
  assert.equal(await call('clear-unused-video'), true)
  assert.deepEqual(await fs.readdir(cache), ['notes.txt'])
  assert.equal(await call('delete-music-video', 12), true)
  assert.equal(await call('music-video-isexists', { id: 12 }), false)
  assert.equal(await fs.readFile(legacy, 'utf8'), 'legacy')
})

test('下载失败、取消和重试不会把残缺视频写入缓存，下次请求可以正常完成', async t => {
  const { call, cache, request } = await setup(t)
  const started = Promise.withResolvers()
  const stream = new PassThrough()
  const get = t.mock.method(axios, 'get', async () => {
    started.resolve()
    return { data: stream }
  })
  const pending = call('get-bili-video', request)
  await started.promise
  stream.write('partial')
  await call('clear-unused-video')
  call('cancel-download-music-video')
  assert.equal(await pending, 'cancel')
  assert.deepEqual(await fs.readdir(cache), [])
  get.mock.mockImplementation(async () => ({ data: Readable.from((async function * () {
    yield 'incomplete'
    throw new Error('connection interrupted')
  })()) }))
  const log = t.mock.method(console, 'error', () => {})
  assert.equal(await call('get-bili-video', request), 'failed')
  assert.equal(log.mock.callCount(), 1)
  assert.deepEqual(await fs.readdir(cache), [])
  assert.equal(await call('music-video-isexists', { id: 12 }), false)
  get.mock.mockImplementation(async () => ({ data: Readable.from(['complete']) }))
  assert.equal(await call('get-bili-video', request), 'success')
  assert.deepEqual(await fs.readdir(cache), ['91_720P.mp4'])
  const { data } = await call('music-video-isexists', { id: 12 })
  assert.equal(await fs.readFile(data.path, 'utf8'), 'complete')
  assert.equal(await call('clear-unused-video'), true)
  assert.equal(await fs.readFile(data.path, 'utf8'), 'complete')
  assert.equal(await call('get-bili-video', { ...request, url: 'https://example.org/video' }), 'failed')
  assert.equal(get.mock.callCount(), 3)
})

test('并发查询共用一次 IPC，取消关联或强制刷新后迟到结果不覆盖新值', async t => {
  const { verifyStoredMusicVideo: verify, invalidateStoredMusicVideoVerifyCache: clear } = await import('../src/utils/musicVideoLookup.js')
  const requests = []
  globalThis.windowApi = { musicVideoIsExists: () => new Promise(resolve => requests.push(resolve)) }
  t.after(() => { clear(); delete globalThis.windowApi })
  const old = verify(1)
  const same = verify('1')
  assert.equal(requests.length, 1)
  clear(1)
  const fresh = verify(1)
  requests[1]({ data: { path: 'new' } })
  const result = await fresh
  result.data.path = 'changed'
  requests[0](false)
  assert.equal(await old, false)
  assert.equal(await same, false)
  assert.equal((await verify(1)).data.path, 'new')
  const force = verify(1, { forceRefresh: true })
  requests[2](false)
  assert.equal(await force, false)
  assert.equal(await verify(1), false)
  assert.equal(requests.length, 3)
})
