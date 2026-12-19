<script setup>
  import { markRaw, onMounted, onBeforeUnmount, watch } from 'vue'
  import Plyr from 'plyr'
  import blankVideo from '../assets/blank.webm'
  import '../assets/css/plyr.css'
  import { musicVideoCheck } from '../utils/player/lazy';
  import { getPlaybackSnapshot } from '../utils/player/playbackTicker';
  import { usePlayerStore } from '../store/playerStore';
  const playerStore = usePlayerStore()
  let plyrInstance = null
  let nativeVideoElement = null

  const muteNativeVideoElement = videoElement => {
    if (!videoElement) return
    videoElement.muted = true
    videoElement.defaultMuted = true
    videoElement.volume = 0
    videoElement.setAttribute('muted', '')
  }

  const mutePlyrInstance = player => {
    if (!player) return
    try {
      player.muted = true
      player.volume = 0
      muteNativeVideoElement(player.media)
    } catch (error) {
      console.warn('静音音乐视频失败:', error)
    }
  }

  const pausePlyrInstance = player => {
    if (!player) return
    try {
      player.pause()
    } catch (error) {
      console.warn('暂停音乐视频失败:', error)
    }
  }

  const syncPlayback = () => {
    if (playerStore.musicVideoDOM !== plyrInstance) return
    musicVideoCheck(getPlaybackSnapshot().seek)
  }

  watch(
    () => playerStore.playing,
    isPlaying => {
      if (isPlaying) syncPlayback()
      else pausePlyrInstance(plyrInstance)
    }
  )

  watch(
    () => playerStore.videoIsPlaying,
    isPlaying => {
      if (!plyrInstance) return
      mutePlyrInstance(plyrInstance)
      if (!isPlaying) pausePlyrInstance(plyrInstance)
    }
  )
  
  onMounted(() => {
    const config = {
      // 背景视频跟随歌曲时间轴，不能读写独立 MV 的倍速和音量。
      storage: { enabled: false },
      muted: true,
      volume: 0,
      loadSprite: false,
      blankVideo,
      autoplay: false,
      controls: []
    };
    const player = new Plyr('#video-player', config)
    plyrInstance = player
    playerStore.musicVideoDOM = markRaw(player)
    
    let sources = []
    let videoPath = playerStore.currentMusicVideo.path
    
    // 处理本地文件路径，确保使用 file:// 协议
    if (videoPath && !videoPath.startsWith('http')) {
      videoPath = windowApi?.toFileUrl ? windowApi.toFileUrl(videoPath) : videoPath
    }
    
    sources.push({
      src: videoPath,
      type: "video/mp4",
    })
    
    player.source = {
      type: 'video',
      sources: sources,
    }
    mutePlyrInstance(player)
    
    player.on('error', (event) => {
      console.error('视频播放错误:', event)
    })
    
    player.on('loadedmetadata canplay playing', () => {
      mutePlyrInstance(player)
      syncPlayback()
    })
    
    // 检查视频元素
    const videoElement = player.media
    nativeVideoElement = videoElement
    if (videoElement) {
      muteNativeVideoElement(videoElement)
      // 监听原生视频元素的错误事件
      videoElement.onerror = function(e) {
        console.error('原生视频元素错误:', e)
        console.error('错误详情:', {
          code: videoElement.error?.code,
          message: videoElement.error?.message
        })
      }
    }
  })

  onBeforeUnmount(() => {
    if (nativeVideoElement) {
      nativeVideoElement.onerror = null
      nativeVideoElement = null
    }
    if (plyrInstance) {
      if (playerStore.musicVideoDOM === plyrInstance) {
        playerStore.musicVideoDOM = null
      }
      try {
        plyrInstance.destroy()
      } catch (error) {
        console.warn('销毁视频播放器失败:', error)
      }
      plyrInstance = null
    }
  })
</script>

<template>
    <div class="back-video">
        <video id="video-player" class="video-player" playsinline muted></video>
    </div>
</template>

<style scoped lang="scss">
.back-video {
    width: 100%;
    height: 100%;
    background: black;
    position: fixed;
    top: 0;
    left: 0;
    z-index: 0;
    pointer-events: none;
}

.video-player {
    width: 100% !important;
    height: 100% !important;
    object-fit: cover; /* 确保视频填满容器 */
    background: black;
}

/* 覆盖 Plyr 的默认样式 */
:deep(.plyr) {
    width: 100% !important;
    height: 100% !important;
}

:deep(.plyr__video-wrapper) {
    width: 100% !important;
    height: 100% !important;
}

:deep(.plyr video) {
    width: 100% !important;
    height: 100% !important;
    object-fit: cover !important;
}
</style>
