export const lyricLineBreak = /\r\n?|\n/

// 兼容 [mm:ss:cc]、[mm:ss.xxx] 和全角分隔符。用整数毫秒对齐原文、翻译和罗马音。
export const timeTag = /\[(\d{1,3})\s*[:：.\uFF0E\u3002,，;；/\-_\s]\s*(\d{1,2})(?:\s*[:：.\uFF0E\u3002,，;；/\-_\s]\s*(\d{1,3}))?\]/g
export const metadataLine = /^\s*\[(?:ar|ti|al|by|offset|re|ve|au|length|language|lang)\s*:[^\]]*\]\s*$/i

export function formatTime(ms) {
  const minutes = String(Math.floor(ms / 60000)).padStart(2, '0')
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0')
  return '[' + minutes + ':' + seconds + '.' + String(ms % 1000).padStart(3, '0') + ']'
}

export const timeTagSingle = new RegExp(timeTag.source)

export function timeTagMs([, minutes, seconds, fraction = '']) {
  return minutes * 60000 + seconds * 1000 + Number(fraction.padEnd(3, '0'))
}

export function getLyricText(value) {
  if (typeof value === 'string') return value
  return typeof value?.lyric === 'string' ? value.lyric : ''
}

// 缺少原文时优先显示译文，其次是罗马音，同一轨只使用一次。
export function getLyricTracks(payload) {
  const original = getLyricText(payload.lrc).trim()
  const translation = getLyricText(payload.tlyric).trim()
  const romanization = getLyricText(payload.romalrc).trim()
  return {
    original: original || translation || romanization,
    translation: original ? translation : '',
    romanization: original || translation ? romanization : '',
  }
}
