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
  download: null,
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

  // 同一时刻只处理队首。准备路径和 Chromium 创建下载项期间也能暂停或取消。
  function finish(error) {
    moduleState.download = null
    updateWindowProgress(-1)
    if (error) sendToRenderer('download-error', error)
    if (!moduleState.isClose) sendToRenderer('download-next')
  }

  ipcMain.on('download-resume', () => {
    const task = moduleState.download
    if (!task || task.cancelled) return
    task.paused = false
    task.item?.resume()
  })

  function cancel() {
    const task = moduleState.download
    if (!task) return
    task.cancelled = true
    task.item?.cancel()
  }

  ipcMain.on('download-pause', (_event, close) => {
    if (close === 'shutdown') {
      moduleState.isClose = true
      return cancel()
    }
    const task = moduleState.download
    if (!task || task.cancelled) return
    task.paused = true
    task.item?.pause()
  })
  ipcMain.on('download-cancel', cancel)

  ipcMain.on('download', async (_event, args = {}) => {
    const parsedDownloadUrl = parseSafeRemoteUrl(args.url)
    if (!parsedDownloadUrl) return finish('invalidDownloadUrl')
    const local = settingsStore.get('settings.local')
    if (!local?.downloadFolder) return finish('noSavePath')

    const task = {
      saveLyricFile: local.downloadSaveLyricFile,
      fileName: args.name,
      lyrics: args.lyrics,
      coverUrl: parseSafeRemoteUrl(args.coverUrl)?.toString(),
      artists: args.artists,
      album: args.album,
    }
    moduleState.download = task
    try {
      task.resolvedSavePath = await prepareDownloadDestination(args, local)
    } catch (error) {
      console.error('无法创建下载路径:', error)
      return finish('downloadPathUnavailable')
    }
    if (task.cancelled) return finish()
    const activeWin = getActiveWindow()
    if (!activeWin || activeWin.isDestroyed?.() || activeWin.webContents.isDestroyed?.()) {
      return finish('downloadWindowUnavailable')
    }

    try {
      activeWin.webContents.downloadURL(parsedDownloadUrl.toString())
    } catch (error) {
      console.error('无法启动下载:', error)
      finish('downloadStartFailed')
    }
  })

  win.webContents.session.on('will-download', (event, item) => {
    const task = moduleState.download
    if (!task?.resolvedSavePath || task.item) return
    if (task.cancelled) {
      event.preventDefault()
      return finish()
    }
    task.item = item
    item.setSavePath(task.resolvedSavePath)
    if (task.coverUrl) task.coverPromise = fetchDownloadCover(task.coverUrl)
    let lastProgress
    item.on('updated', (_updatedEvent, state) => {
      if (task.cancelled || task.paused) return
      if (state === 'interrupted') {
        if (item.canResume()) item.resume()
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
      task.item = null
      task.resolvedSavePath = null
      if (state === 'completed') {
        try {
          await finalizeDownloadMetadata(item, task)
        } catch (error) {
          console.warn('处理下载元数据失败:', error)
        }
      }
      finish(state === 'interrupted' ? 'downloadInterrupted' : null)
    })
    if (task.paused) item.pause()
  })
}
