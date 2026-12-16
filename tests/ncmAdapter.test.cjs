const assert = require('node:assert/strict')
const { once } = require('node:events')
const http = require('node:http')
const { test } = require('node:test')
const axios = require('axios')
const { createNcmAdapter } = require('../src/shared/ncmAdapter.mjs')
const { mergeCookieStrings, parseCookieString } = require('../src/shared/cookies.mjs')

test('后传入的 cookie 覆盖同名值，保留值中的等号，忽略空内容', () => {
  const merged = mergeCookieStrings('a=1; b=x=y; empty=; malformed', ' a = 2 ; c = 3 ')
  assert.equal(merged, 'a=2; b=x=y; c=3')
  assert.equal(parseCookieString(merged).get('b'), 'x=y')
})

test('桌面 JSON 走 IPC，保留状态码检查，上传文件和移动端请求直接走 HTTP', async t => {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    res.end(JSON.stringify({ type: req.headers['content-type'], body: Buffer.concat(chunks).toString() }))
  })
  server.listen(0, '127.0.0.1')
  t.after(() => { server.close(); delete globalThis.windowApi })
  await once(server, 'listening')
  const baseURL = 'http://127.0.0.1:' + server.address().port
  const client = axios.create({ baseURL, adapter: createNcmAdapter(axios), proxy: false })
  const calls = []
  globalThis.windowApi = {
    async requestNcmApi(request) {
      calls.push(request)
      return { status: request.url.endsWith('/error') ? 403 : 200, data: { ok: true } }
    },
  }
  assert.equal((await client.post('/song', { id: 1 }, { params: { page: 2 } })).data.ok, true)
  assert.equal(calls[0].url, baseURL + '/song')
  assert.equal(calls[0].method, 'post')
  assert.equal(calls[0].data, '{"id":1}')
  assert.equal(calls[0].params.page, 2)
  await assert.rejects(client.get('/error'), error => axios.isAxiosError(error) && error.response.status === 403)
  const body = new FormData()
  body.set('file', new Blob(['test-audio']), 'sample.wav')
  const upload = (await client.post('/upload', body)).data
  assert.match(upload.type, /multipart\/form-data; boundary=/)
  assert.match(upload.body, /filename="sample.wav"/)
  assert.match(upload.body, /test-audio/)
  delete globalThis.windowApi
  const direct = await client.post('/song', { id: 3 })
  assert.equal(direct.data.body, '{"id":3}')
  assert.equal(calls.length, 2)
})

test('主进程网易云请求保留会话覆盖顺序和登录回写，提交请求遇到超时不会重发', async t => {
  const { registerNcmIpc } = require('../src/electron/ipc/ncmIpc')
  const handlers = new Map()
  const writes = []
  const cookies = {
    get: async ({ url }) => [{ name: 'test', value: url.includes('localhost') ? 'first' : 'second' }],
    set: async details => writes.push(details),
    remove: async (_url, name) => writes.push(name),
  }
  const ipcMain = { removeHandler: name => handlers.delete(name), handle: (name, fn) => handlers.set(name, fn) }
  registerNcmIpc({ ipcMain, win: { webContents: { session: { cookies } } } })
  const previous = axios.defaults.adapter
  t.after(() => { axios.defaults.adapter = previous })
  const calls = []
  axios.defaults.adapter = async config => {
    calls.push(config)
    if (config.method === 'post') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    return { status: 200, data: { ok: true }, headers: {
      'set-cookie': ['new=abc=; Path=/; HttpOnly', 'expired=; Max-Age=0'],
    } }
  }
  const invoke = request => handlers.get('ncm-api-request')({}, request)
  const url = 'http://localhost:36530/song'
  await assert.rejects(invoke({ url: 'https://example.org/song' }), /unsupported-ncm/)
  const result = await invoke({ url, headers: { host: 'ignored' }, params: { cookie: 'test=override' } })
  assert.equal(result.data.ok, true)
  assert.equal(calls[0].headers.Cookie, 'test=second')
  assert.equal(calls[0].headers.host, undefined)
  assert.equal(calls[0].params.cookie, 'test=override')
  assert.equal(writes[0].value, 'abc=')
  assert.equal(writes[0].httpOnly, true)
  assert.equal(writes[1], 'expired')
  assert.equal((await invoke({ url, method: 'post' })).status, 504)
  assert.equal(calls.length, 2)
})

test('主进程并发网易云请求共享一次会话 Cookie 读取', async t => {
  const { registerNcmIpc } = require('../src/electron/ipc/ncmIpc')
  const handlers = new Map()
  let cookieReads = 0
  const cookies = {
    get: async () => {
      cookieReads++
      await new Promise(resolve => setImmediate(resolve))
      return [{ name: 'MUSIC_U', value: 'session' }]
    },
  }
  const ipcMain = { removeHandler: name => handlers.delete(name), handle: (name, fn) => handlers.set(name, fn) }
  registerNcmIpc({ ipcMain, win: { webContents: { session: { cookies } } } })
  const previous = axios.defaults.adapter
  t.after(() => { axios.defaults.adapter = previous })
  axios.defaults.adapter = async config => ({
    status: 200,
    data: { ok: true, cookie: config.params.cookie },
    headers: {},
  })
  const invoke = request => handlers.get('ncm-api-request')({}, request)
  const url = 'http://localhost:36530/song'
  const results = await Promise.all([invoke({ url }), invoke({ url }), invoke({ url })])
  assert.deepEqual(results.map(result => result.data.cookie), Array(3).fill('MUSIC_U=session'))
  assert.equal(cookieReads, 2)
})

test('远程媒体保留域名和请求头限制，超时重试后返回音频数据', async t => {
  const { registerRemoteMediaIpc } = require('../src/electron/ipc/remoteMediaIpc')
  const handlers = new Map()
  const ipcMain = { removeHandler: name => handlers.delete(name), handle: (name, fn) => handlers.set(name, fn) }
  registerRemoteMediaIpc({ ipcMain })
  const previous = axios.defaults.adapter
  t.after(() => { axios.defaults.adapter = previous })
  const calls = []
  axios.defaults.adapter = async config => {
    calls.push(config)
    if (calls.length === 1) throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
    return { status: 200, data: Buffer.from('audio'), headers: {} }
  }
  await assert.rejects(handlers.get('remote-audio-metadata')({}, 'http://localhost/file'), /unsupported-remote/)
  await assert.rejects(handlers.get('trusted-resource-request')({}, { url: 'https://example.org/file' }), /unsupported-trusted/)
  const bytes = await handlers.get('audio-buffer-request')({}, {
    url: 'https://music.126.net/file', option: { headers: { cookie: 'ignored', accept: 'audio/*' } },
  })
  assert.equal(calls.length, 2)
  assert.equal(calls[1].headers.get('cookie'), undefined)
  assert.equal(calls[1].headers.get('accept'), 'audio/*')
  assert.equal(bytes.toString(), 'audio')
})
