const { ipcMain } = require('electron')
const { prepareDownloadDestination, writeLyricFileIfNeeded } = require('./downloadFiles')
const { buildDownloadLyrics } = require('../shared/downloadLyrics.mjs')
const axios = require('axios')
const path = require('path')
const { spawn } = require('child_process')
const { parseFile, updateFile } = require('music-metadata')
const {
  getImageMime,
  getImageMimeByPath,
  isHttpUrl,
  isPrivateNetworkHost,
  parseUrlSafely,
  toZeroCopyBuffer,
} = require('./ipcHelpers')
const { writeMp3DownloadTags } = require('./downloadTags')
const { getMainWindow, sendToMainWindow, setMainWindowProgress } = require('./mainWindowBridge')
const { getSharedSettingsStore } = require('./settingsStore')

const COVER_TRANSCODE_TIMEOUT_MS = 10000

const moduleState = {
  initialized: false,
  isClose: false,
  download: null,
}

function inferCoverImageMime(buffer, contentType = '', sourceUrl = '') {
  const headerMime = String(contentType || '').split(';')[0].trim().toLowerCase()
  if (headerMime === 'image/png' || headerMime === 'image/jpeg' || headerMime === 'image/jpg' || headerMime === 'image/webp') {
    return headerMime === 'image/jpg' ? 'image/jpeg' : headerMime
  }

  const buf = toZeroCopyBuffer(buffer)
  if (buf.length > 12 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'image/png'
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg'
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'

  const lowerUrl = String(sourceUrl || '').split('?')[0].toLowerCase()
  if (/\.(png|jpe?g|webp)$/.test(lowerUrl)) return getImageMimeByPath(lowerUrl)
  return headerMime.startsWith('image/') ? getImageMime(headerMime, buf) : ''
}

function convertCoverWithFfmpeg(buffer) {
  let ffmpegPath
  try {
    ffmpegPath = require('./ffmpeg')
  } catch (error) {
    return Promise.reject(error)
  }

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
      windowsHide: true,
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

module.exports = function registerMusicDownload(win, settingsStore = getSharedSettingsStore()) {
  if (moduleState.initialized) return
  moduleState.initialized = true

  const pendingDownloads = new Set()
  let downloadSerial = 0

  // 同一时刻只处理队首。准备路径和 Chromium 创建下载项期间也能暂停或取消。
  function finish(error, task) {
    if (moduleState.download !== task) return
    moduleState.download = null
    setMainWindowProgress(-1)
    if (error) sendToMainWindow('download-error', error)
    if (!moduleState.isClose) sendToMainWindow('download-next')
  }

  ipcMain.on('download-resume', () => {
    const task = moduleState.download
    if (!task || task.cancelled) return
    task.paused = false
    task.item?.resume()
  })

  function cancel(task = moduleState.download) {
    if (!task) return
    task.cancelled = true
    if (task.item) task.item.cancel()
    // 等待路径或响应头时还没有 DownloadItem，不应让已取消的请求阻塞下一首。
    else if (!task.url || pendingDownloads.has(task.url)) finish(null, task)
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
  ipcMain.on('download-cancel', () => cancel())

  ipcMain.on('download', async (_event, args = {}) => {
    moduleState.isClose = false
    const previous = moduleState.download
    moduleState.download = null
    cancel(previous)

    const parsedDownloadUrl = parseSafeRemoteUrl(args.url)
    if (!parsedDownloadUrl) return finish('invalidDownloadUrl', null)
    const local = settingsStore.get('settings.local')
    if (!local?.downloadFolder) return finish('noSavePath', null)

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
      return finish('downloadPathUnavailable', task)
    }
    if (task.cancelled || moduleState.download !== task) return finish(null, task)
    const activeWin = getMainWindow()
    if (!activeWin || activeWin.webContents.isDestroyed?.()) {
      return finish('downloadWindowUnavailable', task)
    }

    // 同地址立即重试时，用不会发给服务器的 URL 片段区分仍在等待响应的旧请求。
    while (pendingDownloads.has(parsedDownloadUrl.href)) {
      parsedDownloadUrl.hash = `hm-download-${++downloadSerial}`
    }
    task.url = parsedDownloadUrl.href
    pendingDownloads.add(task.url)
    try {
      activeWin.webContents.downloadURL(task.url)
    } catch (error) {
      pendingDownloads.delete(task.url)
      console.error('无法启动下载:', error)
      finish('downloadStartFailed', task)
    }
  })

  win.webContents.session.on('will-download', (event, item) => {
    // 重定向后仍按初始地址匹配，迟到的旧下载不能占用新任务的保存路径。
    if (!pendingDownloads.size) return
    const [url] = item.getURLChain()
    if (!pendingDownloads.delete(url)) return
    const task = moduleState.download
    if (task?.url !== url) {
      event.preventDefault()
      return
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
      setMainWindowProgress(progress / 100)
      sendToMainWindow('download-progress', progress)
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
      const failed = state !== 'completed' && !task.cancelled
      finish(failed ? 'downloadInterrupted' : null, task)
    })
    if (task.paused) item.pause()
  })
}
