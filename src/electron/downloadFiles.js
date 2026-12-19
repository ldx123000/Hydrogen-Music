const fs = require('node:fs/promises')
const path = require('node:path')
const LINUX_STEM_MAX_BYTES = 224

function sanitize(name) {
  let normalized = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[\uD800-\uDBFF]$/, '')
    .replace(/[. ]+$/g, '') || 'unknown'
  // Linux 文件名按字节限制。给重名后缀、扩展名和 .crdownload 留出空间。
  if (process.platform === 'linux' && Buffer.byteLength(normalized) > LINUX_STEM_MAX_BYTES) {
    const bytes = Buffer.from(normalized)
    let end = LINUX_STEM_MAX_BYTES
    while ((bytes[end] & 0xc0) === 0x80) end--
    normalized = bytes.toString('utf8', 0, end).replace(/[. ]+$/g, '')
  }
  return /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(normalized) ? '_' + normalized : normalized
}

function normalizeDownloadExtension(value) {
  const normalized = String(value || '')
    .trim()
    .replace(/^\./, '')
    .toLowerCase()
  return /^[a-z0-9]{1,8}$/.test(normalized) ? normalized : 'bin'
}

async function prepareDownloadDestination({ name, type, lyrics }, { downloadFolder, downloadCreateSongFolder, downloadSaveLyricFile }) {
  const baseName = sanitize(name)
  const extension = normalizeDownloadExtension(type)
  const root = path.resolve(downloadFolder)
  let created = !!(await fs.mkdir(root, { recursive: true }))
  let folder = root
  if (downloadCreateSongFolder) {
    // 复用已有歌曲目录，遇到同名文件则另选目录。
    for (let suffix = 0; ; suffix++) {
      folder = path.join(root, suffix ? baseName + ' (' + suffix + ')' : baseName)
      try {
        created = !!(await fs.mkdir(folder, { recursive: true }))
        break
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
  }

  // 播放器按不含扩展名的文件名配对外置歌词，跨格式同名也要避让。
  const saveLyrics = downloadSaveLyricFile && (lyrics?.lrc || lyrics?.tlyric || lyrics?.romalrc)
  const occupied = new Set()
  if (!created) {
    const prefix = baseName.normalize().toLowerCase()
    for (const entry of await fs.readdir(folder)) {
      // 即使只写内嵌歌词，也不能让旧的同名 LRC 或 TXT 覆盖它。
      if (!saveLyrics && !/\.(?:lrc|txt)$/i.test(entry)) continue
      const lower = entry.normalize().toLowerCase()
      if (lower.startsWith(prefix)) occupied.add(path.parse(lower).name)
    }
  }
  for (let suffix = 0; ; suffix++) {
    const stem = suffix ? baseName + ' (' + suffix + ')' : baseName
    if (occupied.has(stem.normalize().toLowerCase())) continue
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
