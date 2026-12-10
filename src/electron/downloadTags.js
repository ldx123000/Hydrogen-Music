const fs = require('node:fs')
const fsp = fs.promises
const path = require('node:path')

async function writeMp3DownloadTags(audioPath, patch) {
  const { parseFile, updateFile } = await import('music-metadata')
  const { common, format } = await parseFile(audioPath)
  if (patch.picture) {
    const otherPictures = (common.picture || []).filter(picture => picture.type !== 'Cover (front)')
    patch = { ...patch, picture: [...patch.picture, ...otherPictures] }
  }
  if (!format.tagTypes.includes('ID3v2.2') && !format.tagTypes.includes('ID3v2.3')) {
    return updateFile(audioPath, patch)
  }

  const replacement = { ...common, ...patch }
  if (!format.tagTypes.includes('ID3v1')) {
    return updateFile(audioPath, replacement, { replaceId3: true })
  }

  // replaceId3 removes the 128-byte ID3v1 footer. Restore it before publishing the new file.
  const tempDir = await fsp.mkdtemp(path.join(path.dirname(audioPath), '.hydrogen-id3-'))
  try {
    const staged = path.join(tempDir, 'track.mp3')
    await fsp.copyFile(audioPath, staged, fs.constants.COPYFILE_FICLONE)
    const { size } = await fsp.stat(staged)
    const footer = Buffer.concat(await fs.createReadStream(staged, { start: size - 128 }).toArray())
    await updateFile(staged, replacement, { replaceId3: true })
    await fsp.appendFile(staged, footer)
    await fsp.rename(staged, audioPath)
  } finally {
    await fsp.rm(tempDir, { recursive: true, force: true })
  }
}

module.exports = { writeMp3DownloadTags }
