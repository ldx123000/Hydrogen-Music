// 兼容 [mm:ss:cc]、[mm:ss.xxx] 和全角分隔符。用整数毫秒对齐原文、翻译和罗马音。
const timeTag = /\[(\d{1,3})\s*[:：.\uFF0E\u3002,，;；/\-_\s]\s*(\d{1,2})(?:\s*[:：.\uFF0E\u3002,，;；/\-_\s]\s*(\d{1,3}))?\]/g
const metadataLine = /^\s*\[(?:ar|ti|al|by|offset|re|ve|au|length|language|lang)\s*:[^\]]*\]\s*$/i

function formatTime(ms) {
  const minutes = String(Math.floor(ms / 60000)).padStart(2, '0')
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  return '[' + minutes + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0') + ']'
}

function buildDownloadLyrics({ lyrics, fileName, artists, album }) {
  const timeline = new Map()
  const prelude = []
  function addLines(text, beforeFirstTag) {
    if (typeof text !== 'string') return
    for (const raw of text.split(/\r?\n/)) {
      const tags = [...raw.matchAll(timeTag)]
      if (!tags.length) {
        if (beforeFirstTag && raw.trim() && !metadataLine.test(raw)) prelude.push(raw.trim())
        continue
      }
      beforeFirstTag = false
      const line = raw.replace(timeTag, '').trim()
      if (!line) continue
      for (const [, minutes, seconds, fraction = ''] of tags) {
        const ms = minutes * 60000 + seconds * 1000 + Number(fraction.padEnd(3, '0'))
        if (!timeline.has(ms)) timeline.set(ms, [])
        timeline.get(ms).push(line)
      }
    }
  }
  addLines(lyrics.lrc, true)
  addLines(lyrics.tlyric, false)
  addLines(lyrics.romalrc, false)

  const lines = []
  if (fileName) lines.push('[ti:' + fileName + ']')
  if (Array.isArray(artists) && artists.length) lines.push('[ar:' + artists.join(' / ') + ']')
  if (album) lines.push('[al:' + album + ']')
  for (const line of prelude) lines.push(line)
  for (const ms of [...timeline.keys()].sort((a, b) => a - b)) {
    const tag = formatTime(ms)
    for (const line of timeline.get(ms)) lines.push(tag + line)
  }
  const text = lines.length ? lines.join('\n') + '\n' : ''
  // 只有外置 LRC 需要来源标记。无时间轴时，内嵌歌词只保留正文。
  const embedded = timeline.size ? text : prelude.map(line =>
    line.replace(/\[[^\]]+\]/g, '').replace(/[\t ]+/g, ' ').trim()
  ).filter(Boolean).join('\n')
  return { sidecar: '[by:Hydrogen Music]\n' + text, embedded }
}

module.exports = { buildDownloadLyrics }
