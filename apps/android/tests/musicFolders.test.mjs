import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolveLegacyMusicFolders, scanFolderUris } from '../src/utils/androidMusicFolders.mjs'

const downloads = { uri: 'content://docs/tree/17', name: '歌曲', legacyName: 'Download/歌曲' }
const library = { uri: 'content://docs/tree/35', name: '歌曲', legacyName: 'Music/歌曲' }
const card = { uri: 'content://card/tree/17', name: '收藏', legacyName: '收藏' }

test('迁移旧设置，分别保留下载位置和多个本地目录', () => {
    const original = { downloadFolder: downloads.legacyName, localFolder: [library.legacyName, card.name] }
    const local = resolveLegacyMusicFolders(original, [library, downloads, card])
    assert.deepEqual(scanFolderUris(local, 'downloaded'), [downloads.uri])
    assert.deepEqual(scanFolderUris(local, 'local'), [library.uri, card.uri])
    assert.deepEqual(local.folderNames, { [downloads.uri]: downloads.name, [library.uri]: library.name, [card.uri]: card.name })
    assert.equal(original.downloadFolder, downloads.legacyName)
})

test('重名或授权已丢失的旧目录保留原值，不能冒用其他授权或公共下载目录', () => {
    const local = resolveLegacyMusicFolders({ downloadFolder: '歌曲', localFolder: ['已移除'] }, [library, downloads])
    assert.deepEqual(scanFolderUris(local, 'downloaded'), ['歌曲'])
    assert.deepEqual(scanFolderUris(local, 'local'), ['已移除'])
})

test('同一授权可供两处使用，清空本地目录后仍然下载到原位置', () => {
    const local = resolveLegacyMusicFolders({
        downloadFolder: downloads.uri, localFolder: [downloads.uri, downloads.legacyName],
        folderNames: { [downloads.uri]: downloads.name },
    }, [downloads])
    assert.deepEqual(local.localFolder, [downloads.uri])
    local.localFolder = []
    assert.deepEqual(scanFolderUris(local, 'local'), [])
    assert.deepEqual(scanFolderUris(local, 'downloaded'), [downloads.uri])
    local.downloadFolder = null
    assert.deepEqual(scanFolderUris(local, 'downloaded'), [])
})
