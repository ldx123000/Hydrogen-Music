const { isDeepStrictEqual } = require('node:util')
const { Menu, globalShortcut, app } = require('electron')
const { getDefaultSettings } = require('../shared/settingsSchema.mjs')
const { getMainWindow, sendToMainWindow } = require('./mainWindowBridge')

const controls = [
    ['play', '播放/暂停', 'music-playing-control'],
    ['last', '上一首', 'music-song-control', 'last'],
    ['next', '下一首', 'music-song-control', 'next'],
    ['volumeUp', '音量加', 'music-volume-up', 'volumeUp'],
    ['volumeDown', '音量减', 'music-volume-down', 'volumeDown'],
    ['processForward', '快进 (3s)', 'music-process-control', 'forward'],
    ['processBack', '后退 (3s)', 'music-process-control', 'back'],
]

let menuControls = []
let lastSongInfo = null

function sendToWindow(win, channel, ...args) {
    const target = win && !win.isDestroyed?.() ? win : getMainWindow()
    if (!target?.webContents || target.webContents.isDestroyed?.()) {
        return sendToMainWindow(channel, ...args)
    }
    target.webContents.send(channel, ...args)
    return true
}

function updateApplicationMenu(win, appRef = app, songInfo = lastSongInfo) {
    if (songInfo !== undefined) lastSongInfo = songInfo
    const activeSongInfo = songInfo ?? lastSongInfo
    const play = () => sendToWindow(win, 'music-playing-control')
    const musicSubmenu = []
    if (activeSongInfo?.name && activeSongInfo.artist) {
        musicSubmenu.push(
            { label: '♪ ' + activeSongInfo.name + ' - ' + activeSongInfo.artist, enabled: false },
            { type: 'separator' },
        )
    }
    musicSubmenu.push(
        { label: '播放/暂停', accelerator: 'Space', click: play },
        { label: '播放/暂停', accelerator: 'F5', click: play },
        ...menuControls.map(({ label, accelerator, click }) => ({ label, accelerator, click })),
        { label: '隐藏播放器', accelerator: 'Escape', click: () => sendToWindow(win, 'hide-player') },
    )

    const menuTemplate = [
        ...(process.platform === 'darwin' && appRef ? [{
            label: appRef.getName ? appRef.getName() : 'Hydrogen Music',
            submenu: [
                { role: 'about' },
                { role: 'quit' },
            ],
        }] : []),
        {
            label: '音乐',
            submenu: musicSubmenu,
        },
        {
            label: '编辑',
            submenu: [
                { label: '撤销', role: 'undo' },
                { label: '重做', role: 'redo' },
                { type: 'separator' },
                { label: '剪切', role: 'cut' },
                { label: '复制', role: 'copy' },
                { label: '粘贴', role: 'paste' },
                ...(process.platform === 'darwin' ? [
                    { label: '删除', role: 'delete' },
                    { label: '全选', role: 'selectAll' },
                ] : [
                    { label: '删除', role: 'delete' },
                    { type: 'separator' },
                    { label: '全选', role: 'selectAll' },
                ]),
            ],
        },
        {
            label: '窗口',
            submenu: [
                { role: 'close', label: '关闭' },
                { role: 'minimize', label: '最小化' },
                { role: 'zoom', label: '缩放' },
                { type: 'separator' },
                { role: 'reload', label: '重新加载' },
                { type: 'separator' },
                { role: 'togglefullscreen', label: '切换全屏' },
                { type: 'separator' },
                { role: 'front', label: '置顶' },
            ],
        },
    ]
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate))
}

// 切歌只更新菜单文字。快捷键仅在启动或变更设置时读取，菜单与全局快捷键共用命令。
module.exports = function registerShortcuts(win, store, settings = store.get('settings')) {
    if (!settings) return

    const saved = Array.isArray(settings.shortcuts) ? settings.shortcuts : []
    const keys = new Map(getDefaultSettings().shortcuts.map(item => [item.id, item]))
    for (const item of saved) {
        const target = keys.get(item?.id)
        if (!target) continue
        for (const field of ['name', 'shortcut', 'globalShortcut']) {
            if (typeof item[field] === 'string') target[field] = item[field]
        }
    }
    const shortcuts = [...keys.values()]
    if (!isDeepStrictEqual(settings.shortcuts, shortcuts)) store.set('settings.shortcuts', shortcuts)
    menuControls = controls.map(([id, label, ...command]) => ({
        label,
        accelerator: keys.get(id).shortcut,
        global: keys.get(id).globalShortcut,
        click: () => sendToWindow(win, ...command),
    }))
    try {
        updateApplicationMenu(win, app, lastSongInfo)
    } catch (error) {
        console.error('创建应用菜单失败:', error)
    }
    globalShortcut.unregisterAll()
    globalShortcut.register('CommandOrControl+Shift+F12', () => {
        const target = win && !win.isDestroyed?.() ? win : getMainWindow()
        if (target?.webContents && !target.webContents.isDestroyed?.()) {
            target.webContents.openDevTools({ mode: 'detach' })
        }
    })
    if (!settings.other?.globalShortcuts) return
    for (const item of menuControls) {
        if (!item.global) continue
        try {
            if (!globalShortcut.register(item.global, item.click)) console.warn('全局快捷键已被占用:', item.global)
        } catch (error) {
            console.error('注册全局快捷键失败:', item.global, error)
        }
    }
}

module.exports.updateApplicationMenu = updateApplicationMenu
