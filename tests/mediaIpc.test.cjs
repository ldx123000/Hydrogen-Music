const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { test } = require('node:test')
const { registerLocalMediaIpc } = require('../src/electron/ipc/localMediaIpc')
const { registerPlaybackIpc } = require('../src/electron/ipc/playbackIpc')
const { registerSettingsIpc } = require('../src/electron/ipc/settingsIpc')
const { registerLyricWindowIpc } = require('../src/electron/ipc/lyricWindowIpc')

function createIpc() {
  const channels = new Map()
  const register = (name, fn) => channels.set(name, fn)
  return { on: register, handle: register, call: (name, ...args) => channels.get(name)({}, ...args) }
}

test('封面按大小和原顺序选择，不缓存已更改的文件，文件读取限制在授权目录内', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-ipc-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'demo.mp3')
  await fs.writeFile(file, 'audio')
  await fs.writeFile(path.join(dir, 'demo.png'), '123')
  await fs.writeFile(path.join(dir, 'folder.jpg'), '456')
  const ipcMain = createIpc()
  const roots = [dir]
  const allowed = registerLocalMediaIpc({ ipcMain, getConfiguredMediaRoots: () => roots })
  assert.equal(await allowed(file), file)
  const getCover = () => ipcMain.call('get-image-base64', file)
  assert.deepEqual(await Promise.all([getCover(), getCover()]), Array(2).fill('data:image/png;base64,MTIz'))
  await fs.writeFile(path.join(dir, 'folder.jpg'), '456789')
  assert.equal(await getCover(), 'data:image/jpeg;base64,NDU2Nzg5')
  assert.equal((await ipcMain.call('read-local-audio-buffer', file)).toString(), 'audio')
  roots.length = 0
  assert.equal(await allowed(file), '')
  assert.equal(await getCover(), null)
  assert.equal(await ipcMain.call('get-local-song-assets', file), null)
  await assert.rejects(ipcMain.call('read-local-audio-buffer', file), /unsupported-local/)
})

test('完整队列和独立进度按写入先后恢复，切换队列不会套用上首歌的进度', t => {
  const ipcMain = createIpc()
  const playlistStore = new Map()
  const progressStore = new Map()
  const quit = t.mock.fn()
  registerPlaybackIpc({ ipcMain, app: { quit }, playlistStore, progressStore })
  t.mock.method(Date, 'now', () => 100)
  assert.equal(ipcMain.call('get-last-playlist'), null)
  const list = { songList: [{ id: 7 }, { id: 8 }], songId: 7, currentIndex: 0, progress: 1 }
  ipcMain.call('save-last-playlist', JSON.stringify(list))
  ipcMain.call('save-last-playback-progress', { songId: 8, currentIndex: 1, progress: 23.125 })
  assert.equal(playlistStore.get('playlist').progress, 1)
  const restored = ipcMain.call('get-last-playlist')
  assert.equal(restored.progress, 23.125)
  assert.equal(restored.songId, 8)
  ipcMain.call('exit-app', JSON.stringify(list))
  assert.equal(quit.mock.callCount(), 1)
  assert.equal(ipcMain.call('get-last-playlist').songId, 7)
})

test('设置只在初始化和实际迁移时写入，重复读取不写磁盘', async t => {
  const ipcMain = createIpc()
  const settingsStore = new Map()
  const set = t.mock.method(settingsStore, 'set')
  registerSettingsIpc({ ipcMain, settingsStore, registerShortcuts() {} })
  await ipcMain.call('get-settings')
  await ipcMain.call('get-settings')
  assert.equal(set.mock.callCount(), 1)
  settingsStore.get('settings').music.localHifiOutputMode = 'wasapi-exclusive'
  assert.equal((await ipcMain.call('get-settings')).music.localHifiOutputMode, 'exclusive')
  await ipcMain.call('get-settings')
  assert.equal(set.mock.callCount(), 2)
})

test('歌词转发只发给当前窗口，关闭和重建后不会复用旧窗口', t => {
  const ipcMain = createIpc()
  const create = () => ({ isDestroyed: () => false, webContents: { send: t.mock.fn() } })
  let active = create()
  const first = active
  registerLyricWindowIpc({ ipcMain, lyricFunctions: { getLyricWindow: () => active } })
  ipcMain.call('update-lyric-data', '第一句')
  active = null
  ipcMain.call('update-lyric-data', '关闭')
  active = create()
  ipcMain.call('current-lyric-data', '第二句')
  assert.equal(first.webContents.send.mock.callCount(), 1)
  assert.deepEqual(active.webContents.send.mock.calls[0].arguments, ['lyric-update', '第二句'])
})

test('播放本地歌曲只解析一次标签，外置同步歌词仍优先，重新加载可读到文件变化', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hydrogen-assets-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'demo.mp3')
  await fs.writeFile(file, 'audio')
  const ipcMain = createIpc()
  const parseMetadata = t.mock.fn(async () => ({
    common: { picture: [{ format: 'image/png', data: Buffer.from('123') }] },
    native: { 'ID3v2.4': [{ id: 'TXXX:LYRICS', value: '[00:01]内嵌' }] },
  }))
  registerLocalMediaIpc({ ipcMain, getConfiguredMediaRoots: () => [dir], parseMetadata })
  const read = () => ipcMain.call('get-local-song-assets', file)
  const result = await read()
  assert.equal(result.localCover, 'data:image/png;base64,MTIz')
  assert.equal(result.lyric.lrc.lyric, '[00:01]内嵌')
  assert.equal(parseMetadata.mock.callCount(), 1)
  await fs.writeFile(path.join(dir, 'demo.lrc'), '[00:01]外置')
  assert.equal((await read()).lyric.lrc.lyric, '[00:01]外置')
  assert.equal(parseMetadata.mock.callCount(), 2)
})

test('窗口大小未变时不重复写磁盘，关闭窗口记忆只清空一次', t => {
  const { EventEmitter } = require('node:events')
  const { createMainWindowState } = require('../src/electron/windowState')
  const key = 'settings.other.rememberWindowSize'
  const settings = new Map([[key, true]])
  let writes = 0
  const state = { get store() { return {} }, set store(value) { writes++ }, clear: t.mock.fn() }
  const win = Object.assign(new EventEmitter(), {
    isMinimized: () => false, getNormalBounds: t.mock.fn(() => ({ width: 1280, height: 780 })),
  })
  createMainWindowState(settings, state, { width: 1920, height: 1080 }).manage(win)
  for (let i = 0; i < 100; i++) win.emit('resize')
  assert.equal(win.getNormalBounds.mock.callCount(), 0)
  win.emit('hide')
  win.emit('close')
  assert.equal(writes, 1)
  settings.set(key, false)
  win.emit('save-window-state')
  win.emit('close')
  assert.equal(state.clear.mock.callCount(), 1)
})
