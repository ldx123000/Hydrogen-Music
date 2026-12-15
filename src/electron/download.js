const { ipcMain } = require('electron')
const { prepareDownloadDestination, writeLyricFileIfNeeded } = require('./downloadFiles')
const { buildDownloadLyrics } = require('./downloadLyrics')
const axios = require('axios')
const Store = require('electron-store').default
const path = require('path')
const { spawn } = require('child_process')
const ffmpegPath = require('./ffmpeg')
const { isHttpUrl, isPrivateNetworkHost, parseUrlSafely } = require('./ipcHelpers')
const { writeMp3DownloadTags } = require('./downloadTags')

const COVER_TRANSCODE_TIMEOUT_MS = 10000

const moduleState = {
  initialized: false,
  win: null,
  isClose: false,
  currentDownloadItem: null,
  pendingDownloadContext: null,
}

function getActiveWindow() {
  return moduleState.win
}

function sendToRenderer(channel, payload) {
  const win = getActiveWindow()
  if (!win || win.isDestroyed?.()) return
  if (!win.webContents || win.webContents.isDestroyed?.()) return
  if (typeof payload === 'undefined') win.webContents.send(channel)
  else win.webContents.send(channel, payload)
}

function updateWindowProgress(progress) {
  const win = getActiveWindow()
  if (!win || win.isDestroyed?.()) return
  try {
    win.setProgressBar(progress)
  } catch (_) {}
}

function inferCoverImageMime(buffer, contentType = '', sourceUrl = '') {
  const headerMime = String(contentType || '').split(';')[0].trim().toLowerCase()
  if (headerMime === 'image/png' || headerMime === 'image/jpeg' || headerMime === 'image/jpg' || headerMime === 'image/webp') {
    return headerMime === 'image/jpg' ? 'image/jpeg' : headerMime
  }

  const buf = Buffer.from(buffer || [])
  if (buf.length > 12 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png'
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg'
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'

  const lowerUrl = String(sourceUrl || '').split('?')[0].toLowerCase()
  if (lowerUrl.endsWith('.png')) return 'image/png'
  if (lowerUrl.endsWith('.jpg') || lowerUrl.endsWith('.jpeg')) return 'image/jpeg'
  if (lowerUrl.endsWith('.webp')) return 'image/webp'

  return ''
}

function convertCoverWithFfmpeg(buffer) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-frames:v', '1',
      '-f', 'image2pipe',
      '-vcodec', 'png',
      'pipe:1',
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdoutChunks = []
    const stderrChunks = []
    let settled = false

    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      if (error) reject(error)
      else resolve(value)
    }

    const timeout = setTimeout(() => {
      try { child.kill() } catch (_) {}
      finish(new Error('cover transcode timed out'))
    }, COVER_TRANSCODE_TIMEOUT_MS)

    child.stdout.on('data', chunk => stdoutChunks.push(chunk))
    child.stderr.on('data', chunk => stderrChunks.push(chunk))
    child.stdin.on('error', () => {})
    child.on('error', error => finish(error))
    child.on('close', code => {
      if (settled) return

      const output = Buffer.concat(stdoutChunks)
      if (code === 0 && output.length > 0) {
        finish(null, {
          buffer: output,
          mime: 'image/png',
        })
        return
      }

      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim()
      finish(new Error(stderr || `ffmpeg exited with code ${code}`))
    })

    child.stdin.end(buffer)
  })
}

async function prepareCoverForEmbedding(buffer, contentType, sourceUrl) {
  const mime = inferCoverImageMime(buffer, contentType, sourceUrl)
  if (mime === 'image/png' || mime === 'image/jpeg') {
    return {
      buffer,
      mime,
    }
  }

  try {
    const converted = await convertCoverWithFfmpeg(buffer)
    if (converted) return converted
  } catch (error) {
    console.warn('封面转码失败，将尝试原图内嵌:', error && error.message ? error.message : error)
  }

  return {
    buffer,
    mime,
  }
}

function parseSafeRemoteUrl(value) {
  const parsedUrl = parseUrlSafely(value)
  if (!isHttpUrl(parsedUrl)) return null
  return isPrivateNetworkHost(parsedUrl.hostname) ? null : parsedUrl
}

async function fetchDownloadCover(coverUrl) {
  try {
    const resp = await axios.get(coverUrl, { responseType: 'arraybuffer', timeout: 15000 })
    const contentType = (resp.headers && resp.headers['content-type']) || ''
    return await prepareCoverForEmbedding(Buffer.from(resp.data), contentType, coverUrl)
  } catch (error) {
    console.warn('下载封面失败:', error && error.message ? error.message : error)
    return null
  }
}

async function finalizeDownloadMetadata(item, context) {
  if (!context) return
  const audioPath = item.getSavePath()
  if (!audioPath) return
  const parsed = path.parse(audioPath)
  const extLower = (parsed.ext || '').toLowerCase()
  const tagPatch = {}
  const { lyrics } = context
  if (lyrics?.lrc || lyrics?.tlyric || lyrics?.romalrc) {
    const { sidecar, embedded } = buildDownloadLyrics(context)
    if (context.saveLyricFile) {
      await writeLyricFileIfNeeded(path.join(parsed.dir, parsed.name + '.lrc'), sidecar)
    }
    if (embedded) {
      if (extLower === '.mp3') tagPatch.native = { 'TXXX:LYRICS': embedded }
      if (extLower === '.flac') tagPatch.native = { LYRICS: embedded }
    }
  }

  if (context.coverUrl) {
    const preparedCover = await context.coverPromise
    if (preparedCover) {
      const embedBuf = preparedCover.buffer
      const embedMime = preparedCover.mime
      if (extLower === '.mp3' || (extLower === '.flac' && (embedMime === 'image/png' || embedMime === 'image/jpeg'))) {
        // An empty description uses music-metadata's Windows thumbnail-compatible encoding.
        tagPatch.picture = [{ format: embedMime || 'image/jpeg', type: 'Cover (front)', data: embedBuf }]
      } else if (extLower === '.flac') {
        console.warn('FLAC 封面未写入：需要 PNG/JPEG，但当前类型为', embedMime || 'unknown')
      }
    }
  }

  try {
    const artistsArr = Array.isArray(context.artists) ? context.artists.filter(Boolean) : []
    tagPatch.title = context.fileName || parsed.name
    if (context.album) tagPatch.album = context.album
    if (artistsArr.length) {
      tagPatch.artist = artistsArr.join(' / ')
      tagPatch.artists = artistsArr
    }
    if (extLower === '.mp3') {
      tagPatch.comments = [{ language: 'XXX', text: 'Hydrogen Music' }]
      await writeMp3DownloadTags(audioPath, tagPatch)
    } else if (extLower === '.flac') {
      const { parseFile, updateFile } = await import('music-metadata')
      if (tagPatch.picture) {
        const metadata = await parseFile(audioPath)
        tagPatch.picture.push(...(metadata.common?.picture || []).filter(picture => picture.type !== 'Cover (front)'))
      }
      await updateFile(audioPath, tagPatch)
    }
  } catch (e) {
    console.warn('写入基础标签失败:', e && e.message ? e.message : e)
  }
}

module.exports = function registerMusicDownload(win) {
  moduleState.win = win

  if (moduleState.initialized) return
  moduleState.initialized = true
  const settingsStore = new Store({ name: 'settings' })

  ipcMain.on('download-resume', () => {
    if (!moduleState.currentDownloadItem) return
    try { moduleState.currentDownloadItem.resume() } catch (_) {}
  })

  ipcMain.on('download-pause', (_event, close) => {
    if (!moduleState.currentDownloadItem) return
    if (close == 'shutdown') {
      moduleState.isClose = true
      try { moduleState.currentDownloadItem.cancel() } catch (_) {}
      return
    }
    try { moduleState.currentDownloadItem.pause() } catch (_) {}
  })

  ipcMain.on('download-cancel', () => {
    if (!moduleState.currentDownloadItem) return
    try { moduleState.currentDownloadItem.cancel() } catch (_) {}
  })

  ipcMain.on('download', async (_event, args = {}) => {
    const parsedDownloadUrl = parseSafeRemoteUrl(args.url)
    if (!parsedDownloadUrl) {
      sendToRenderer('download-error', 'invalidDownloadUrl')
      sendToRenderer('download-next')
      return
    }

    const local = settingsStore.get('settings.local')
    if (!local?.downloadFolder) {
      sendToRenderer('download-error', 'noSavePath')
      sendToRenderer('download-next')
      return
    }

    let resolvedSavePath
    try {
      resolvedSavePath = await prepareDownloadDestination(args, local)
    } catch (error) {
      console.error('无法创建下载路径:', error)
      sendToRenderer('download-error', 'downloadPathUnavailable')
      sendToRenderer('download-next')
      return
    }

    const activeWin = getActiveWindow()
    if (!activeWin || activeWin.isDestroyed?.() || !activeWin.webContents || activeWin.webContents.isDestroyed?.()) {
      moduleState.pendingDownloadContext = null
      sendToRenderer('download-error', 'downloadWindowUnavailable')
      sendToRenderer('download-next')
      return
    }

    moduleState.pendingDownloadContext = {
      resolvedSavePath,
      saveLyricFile: local.downloadSaveLyricFile,
      fileName: args.name,
      lyrics: args.lyrics,
      coverUrl: parseSafeRemoteUrl(args.coverUrl)?.toString(),
      artists: args.artists,
      album: args.album,
    }
    activeWin.webContents.downloadURL(parsedDownloadUrl.toString())
  })

  win.webContents.session.on('will-download', (_event, item) => {
    const currentDownload = moduleState.pendingDownloadContext
    if (!currentDownload) return
    moduleState.pendingDownloadContext = null
    moduleState.currentDownloadItem = item
    item.setSavePath(currentDownload.resolvedSavePath)
    if (currentDownload.coverUrl) currentDownload.coverPromise = fetchDownloadCover(currentDownload.coverUrl)
    let lastProgress
    item.on('updated', (_updatedEvent, state) => {
      if (state === 'interrupted') {
        // setSavePath 只在 will-download 中有效。断点续传必须沿用原来的文件。
        item.resume()
        return
      }
      const total = item.getTotalBytes()
      const progress = total > 0 ? Math.round(item.getReceivedBytes() / total * 100) : 0
      if (progress === lastProgress) return
      lastProgress = progress
      updateWindowProgress(progress / 100)
      sendToRenderer('download-progress', progress)
    })

    item.once('done', async (_doneEvent, state) => {
      if (state === 'completed') {
        try {
          await finalizeDownloadMetadata(item, currentDownload)
        } catch (error) {
          console.warn('处理下载元数据失败:', error)
        }
      } else {
        console.log(`Download failed: ${state}`)
      }

      updateWindowProgress(-1)
      if (moduleState.currentDownloadItem === item) moduleState.currentDownloadItem = null
      if (!moduleState.isClose) sendToRenderer('download-next')
    })
  })
}
