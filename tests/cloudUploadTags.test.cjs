const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const test = require('node:test')
const { parseFile, updateBuffer } = require('music-metadata')
const upload = require('../src/electron/ncmCloudUpload')

// 10 ms of mono FLAC silence with no tags.
const audio = Buffer.from('ZkxhQ4AAACISABIAAAANAAANCsRA8AAAAbnl+CiEcM+L0UCXUFCB5jQf//h5CAABuFUAAACMQw==', 'base64')

test('cloud upload removes source markers from a copy and keeps unrelated Vorbis comments', async () => {
  const data = await updateBuffer(audio, {
    title: 'Original title',
    native: { SOURCE_SONG_ID: '123', DESCRIPTION: ['Keep this note', 'SOURCE=netease'], CUSTOM_NOTE: 'keep' },
  })
  const original = Buffer.from(data)
  const songFile = { name: 'song.flac', mimetype: 'audio/flac', data }
  const query = { songFile }
  const checked = new Error('upload file inspected')
  let tempFilePath
  await assert.rejects(upload(query, async endpoint => {
    assert.equal(endpoint, '/api/cloud/upload/check')
    tempFilePath = query.songFile.tempFilePath
    const { common, native } = await parseFile(tempFilePath)
    assert.equal(common.title, 'Original title')
    const values = id => native.vorbis.filter(tag => tag.id === id).map(tag => tag.value)
    assert.deepEqual(values('DESCRIPTION'), ['Keep this note'])
    assert.deepEqual(values('SOURCE_SONG_ID'), [])
    assert.deepEqual(values('COMMENT'), ['Hydrogen Music'])
    assert.deepEqual(values('CUSTOM_NOTE'), ['keep'])
    throw checked
  }), error => error === checked)
  assert.equal(query.songFile, songFile)
  assert.deepEqual(Buffer.from(songFile.data), original)
  await assert.rejects(fs.stat(tempFilePath), { code: 'ENOENT' })
})
