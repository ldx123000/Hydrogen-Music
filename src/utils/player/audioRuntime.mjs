import { Howl, Howler } from 'howler'

// Electron 允许直接播放。首次点击时重新解锁音频会清空已恢复的进度。
if (typeof windowApi !== 'undefined') Howler.autoUnlock = false

export { Howl, Howler }
export { createDecodedAudioPlayer as preloadAudio } from './webAudioGapless'
export const canFade = () => true
