const fs = require('node:fs/promises')
const path = require('node:path')

function sanitize(name) {
  const normalized = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[. ]+$/g, '') || 'unknown'
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(normalized) ? '_' + normalized : normalized
}

function normalizeDownloadExtension(value) {
  const normalized = String(value || '')
    .trim()
    .replace(/^\./, '')
    .toLowerCase()
  return /^[a-z0-9]{1,8}$/.test(normalized) ? normalized : 'bin'
}

async function prepareDownloadDestination({ name, type }, { downloadFolder, downloadCreateSongFolder }) {
  const baseName = sanitize(name)
  const extension = normalizeDownloadExtension(type)
  const root = path.resolve(downloadFolder)
  await fs.mkdir(root, { recursive: true })
  let folder = root
  if (downloadCreateSongFolder) {
    // 复用已有歌曲目录，遇到同名文件则另选目录。
    for (let suffix = 0; ; suffix++) {
      folder = path.join(root, suffix ? baseName + ' (' + suffix + ')' : baseName)
      try {
        await fs.mkdir(folder, { recursive: true })
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
  }

  for (let suffix = 0; ; suffix++) {
    const stem = suffix ? baseName + ' (' + suffix + ')' : baseName
    const file = path.join(folder, stem + '.' + extension)
    try {
      await fs.lstat(file)
    } catch (error) {
      if (error.code === 'ENOENT') return file
      throw error
    }
  }
}

async function writeLyricFileIfNeeded(lrcPath, lrcText) {
  try {
    await fs.writeFile(lrcPath, lrcText, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (error.code !== 'EEXIST') console.warn('写入歌词文件失败:', error)
  }
}

module.exports = { prepareDownloadDestination, writeLyricFileIfNeeded }
