const { getLyricTracks, lyricLineBreak, timeTag, timeTagMs, metadataLine, formatTime } = require('../shared/lrc.mjs')

function buildDownloadLyrics({ lyrics, fileName, artists, album }) {
  const timeline = new Map()
  const prelude = []
  function addLines(text, beforeFirstTag) {
    if (typeof text !== 'string') return
    for (const raw of text.split(lyricLineBreak)) {
      const tags = [...raw.matchAll(timeTag)]
      if (!tags.length) {
        if (beforeFirstTag && raw.trim() && !metadataLine.test(raw)) prelude.push(raw.trim())
        continue
      }
      beforeFirstTag = false
      const line = raw.replace(timeTag, '').trim()
      if (!line) continue
      for (const tag of tags) {
        const ms = timeTagMs(tag)
        if (!timeline.has(ms)) timeline.set(ms, [])
        timeline.get(ms).push(line)
      }
    }
  }
  const { original, translation, romanization } = getLyricTracks(lyrics)
  addLines(original, true)
  addLines(translation, false)
  addLines(romanization, false)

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
