const { Menu, globalShortcut, app } = require('electron')
const { getDefaultSettings } = require('../shared/settingsSchema.mjs')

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

function updateApplicationMenu(win, app, songInfo) {
    const play = () => win.webContents.send('music-playing-control')
    const musicSubmenu = []
    if (songInfo?.name && songInfo.artist) {
        musicSubmenu.push({ label: '♪ ' + songInfo.name + ' - ' + songInfo.artist, enabled: false }, { type: 'separator' })
    }
    musicSubmenu.push(
        { label: '播放/暂停', accelerator: 'Space', click: play },
        { label: '播放/暂停', accelerator: 'F5', click: play },
        ...menuControls.map(({ label, accelerator, click }) => ({ label, accelerator, click })),
        { label: '隐藏播放器', accelerator: 'Escape', click: () => win.webContents.send('hide-player') }
    )

    const menuTemplate = [
        ...(process.platform === 'darwin' && app ? [{
            label: app.getName ? app.getName() : 'Hydrogen Music',
            submenu: [
                { role: 'about' },
                { role: 'quit' }
            ]
        }] : []),
        {
            label: '音乐',
            submenu: musicSubmenu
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
                    { label: '全选', role: 'selectAll' }
                ])
            ]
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
                { role: 'front', label: '置顶' }
            ]
        }
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate))
}

// 切歌只更新菜单文字。快捷键仅在启动或变更设置时读取，菜单与全局快捷键共用命令。
module.exports = function registerShortcuts(win, store, settings = store.get('settings')) {
    if (!settings?.shortcuts) return

    const keys = new Map(settings.shortcuts.map(item => [item.id, item]))
    const missing = getDefaultSettings().shortcuts.filter(item => !keys.has(item.id))
    if (missing.length) {
        for (const item of missing) keys.set(item.id, item)
        store.set('settings.shortcuts', [...settings.shortcuts, ...missing])
    }
    menuControls = controls.map(([id, label, ...command]) => ({
        label,
        accelerator: keys.get(id).shortcut,
        global: keys.get(id).globalShortcut,
        click: () => win.webContents.send(...command),
    }))
    try {
        updateApplicationMenu(win, app)
    } catch (error) {
        console.error('创建应用菜单失败:', error)
    }
    globalShortcut.unregisterAll()
    globalShortcut.register('CommandOrControl+Shift+F12', () => win.webContents.openDevTools({ mode: 'detach' }))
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
