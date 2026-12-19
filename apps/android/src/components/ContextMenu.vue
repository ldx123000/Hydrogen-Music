<script setup>
  import { computed, ref, watch, watchPostEffect } from 'vue'
  import { useRouter } from 'vue-router'
  import { createPlaylist, updatePlaylist, deletePlaylist, isPlaylistTrackOperationSuccess } from '@shared/api/playlist'
  import { addToNext, addToNextLocal } from '@shared/utils/player/lazy'
  import { noticeOpen } from '@shared/utils/dialog';
  import { useLibraryStore } from '@shared/store/libraryStore';
  import { useLocalStore } from '@shared/store/localStore';
  import { useOtherStore } from '@shared/store/otherStore';
  import { usePlayerStore } from '@shared/store/playerStore'
  import { useUserStore } from '@shared/store/userStore';
  import { schedulePlaylistCacheInvalidation } from '@shared/utils/cacheInvalidation'
  import { copyToClipboard } from '@shared/utils/clipboard'
  import { useIsMobile } from '../composables/useIsMobile'
  const isMobile = useIsMobile()
  const router = useRouter()
  const libraryStore = useLibraryStore()
  const localStore = useLocalStore()
  const otherStore = useOtherStore()
  const playerStore = usePlayerStore()
  const userStore = useUserStore()
  const menu = ref(null)
  // Android 在应用内打开已授权的目录，不向文件管理器传递单曲 content URI。
  const menuItems = computed(() => otherStore.menuTree?.filter(item =>
    item.id !== 10 || !!otherStore.selectedItem?.scope
  ))

  watchPostEffect(() => {
    if (isMobile.value || !otherStore.contextMenuShow || !menu.value) return
    const { x, y } = otherStore.contextMenuPosition
    const menuList = menu.value
    menuList.style.left = Math.max(0, Math.min(x, document.body.clientWidth - menuList.offsetWidth)) + 'px'
    menuList.style.top = Math.max(0, Math.min(y, document.body.clientHeight - menuList.offsetHeight)) + 'px'
  })

  const isPrivacy = ref(false)
  const createActive = ref(false)
  const justNewPlaylist = ref(false)
  const newPlaylistTitle = ref(null)
  const pendingEdits = new Set()
  let creatingPlaylist = false

  watch(() => userStore.user?.userId, () => {
    newPlaylistTitle.value = null
    createActive.value = false
    justNewPlaylist.value = false
    isPrivacy.value = false
  })

  const getPlaylistDisplayName = playlist => {
    const rawName = playlist?.name ?? playlist?.title ?? ''
    const playlistName = typeof rawName == 'string' ? rawName.trim() : String(rawName || '').trim()
    const isFavoritePlaylist = playlist?.id == userStore.favoritePlaylistId
      || Number(playlist?.specialType) === 5
      || playlistName === '我喜欢的音乐'
      || playlistName.endsWith('喜欢的音乐')

    if (isFavoritePlaylist) return '我喜欢的音乐'
    return playlistName || '歌单'
  }

  const normalizePlaylistTarget = playlistTarget => {
    if (playlistTarget && typeof playlistTarget == 'object') {
      return {
        id: playlistTarget.id,
        name: getPlaylistDisplayName(playlistTarget),
        specialType: playlistTarget.specialType,
      }
    }

    const matchedPlaylist = (libraryStore.playlistUserCreated || []).find(item => item.id == playlistTarget)
    return {
      id: playlistTarget,
      name: matchedPlaylist ? getPlaylistDisplayName(matchedPlaylist) : '歌单',
      specialType: matchedPlaylist?.specialType,
    }
  }

  // 确保在打开“添加到歌单”弹窗时，已加载用户歌单列表
  const ensureUserPlaylistsLoaded = async () => {
    try {
      await libraryStore.loadPlaylistOverview({ reuse: true })
    } catch (e) {
      // 静默失败，弹窗仍可显示，后续可再次尝试
      console.error('加载用户歌单失败:', e)
    }
  }

  watch(
    () => otherStore.addPlaylistShow,
    async (show) => {
      if (show) await ensureUserPlaylistsLoaded()
    },
    { immediate: true }
  )

  const addToPlaylist = () => {
    otherStore.addPlaylistShow = true
  }

  const markPlaylistDetailStale = playlistId => {
    schedulePlaylistCacheInvalidation()
    libraryStore.markPlaylistOverviewStale()
    if (playlistId) libraryStore.invalidatePlaylistDetailCache(playlistId)
  }

  const editPlaylistTrack = async (op, playlist, songId) => {
    const account = userStore.user
    if (!account?.userId || !playlist?.id || !songId) return false
    const key = [account.userId, op, playlist.id, songId].join(':')
    if (pendingEdits.has(key)) return false
    pendingEdits.add(key)
    const adding = op === 'add'
    const failure = adding ? '添加至歌单错误' : '删除失败'
    try {
      const result = await updatePlaylist({ op, pid: playlist.id, tracks: songId })
      if (account !== userStore.user) return false
      if (!isPlaylistTrackOperationSuccess(result)) {
        noticeOpen(failure, 2)
        return false
      }

      const viewing = libraryStore.activePlaylist?.id == playlist.id
      const favorite = userStore.favoritePlaylistId == playlist.id || Number(playlist.specialType) === 5
      if (favorite) userStore.setSongLiked(songId, adding)
      if (viewing && !adding) {
        const index = libraryStore.librarySongs?.findIndex(song => song.id == songId)
        if (index >= 0) libraryStore.librarySongs.splice(index, 1)
      }

      // 只在重新加载前清理一次，避免取消新详情还在进行的分页。
      markPlaylistDetailStale(playlist.id)
      if (viewing) {
        try {
          await libraryStore.updatePlaylistDetail(playlist.id, { deferRemaining: true })
        } catch (error) {
          console.error('更新歌单失败:', error)
        }
      }
      if (account !== userStore.user) return false
      otherStore.addPlaylistShow = false
      createActive.value = false
      noticeOpen(adding ? `已添加到${playlist.name}` : favorite ? '已取消喜欢' : '删除成功', 2)
      return true
    } catch (error) {
      if (account === userStore.user) noticeOpen(failure, 2)
      console.error('编辑歌单失败:', error)
      return false
    } finally {
      pendingEdits.delete(key)
    }
  }

  const deleteFromPlaylist = () => {
    const playlist = otherStore.selectedPlaylist
    if (libraryStore.activePlaylist?.id != playlist?.id) return
    return editPlaylistTrack('del', playlist, otherStore.selectedItem?.id)
  }

  const addToMyPlaylist = (target, songId = otherStore.selectedItem?.id) => {
    return editPlaylistTrack('add', normalizePlaylistTarget(target), songId)
  }

  const newPlaylist = () => {
    otherStore.addPlaylistShow = true
    justNewPlaylist.value = true
  }

  const deleteMyPlaylist = async () => {
    const playlistId = otherStore.selectedItem?.id
    const account = userStore.user
    if (!account?.userId || !playlistId) return
    const key = `${account.userId}:delete:${playlistId}`
    if (pendingEdits.has(key)) return
    pendingEdits.add(key)
    try {
      const result = await deletePlaylist({ id: playlistId })
      if (account !== userStore.user) return
      if (result?.code == 200) {
        markPlaylistDetailStale(playlistId)
        noticeOpen('删除成功', 2)
      } else {
        noticeOpen('删除歌单失败', 2)
      }
    } catch {
      if (account === userStore.user) noticeOpen('删除歌单失败', 2)
    } finally {
      pendingEdits.delete(key)
    }
  }

  const copySongLink = async () => {
    const targetId = otherStore.selectedItem?.id
    if (!targetId) return
    const link = `https://music.163.com/#/song?id=${targetId}`
    otherStore.contextMenuShow = false
    const copied = await copyToClipboard(link)
    noticeOpen(copied ? '歌曲链接已复制' : '复制失败', 2)
  }

  const menuOpt = (id) => {
    otherStore.contextMenuShow = false
    if(id == 1) { addToNext(otherStore.selectedItem, true); return; }
    if(id == 2) { addToNext(otherStore.selectedItem, false); return; }
    if(id == 3) { localStore.updateDownloadList(otherStore.selectedItem); return; }
    if(id == 12) { return copySongLink(); }
    if(id == 11) {
      const song = otherStore.selectedItem
      const albumId = song?.al?.id
      if (!albumId) {
        noticeOpen('暂无专辑信息', 2)
        return
      }
      playerStore.forbidLastRouter = true
      if (song?.source === 'siren') router.push('/siren/album/' + albumId)
      else router.push('/mymusic/album/' + albumId)
      otherStore.contextMenuShow = false
      return
    }
    if(id == 4) { addToPlaylist(); return; }
    if(id == 5) { deleteFromPlaylist(); return; }
    if(id == 6) { newPlaylist(); return; }
    if(id == 7) { deleteMyPlaylist(); return; }
    if(id == 8) { addToNextLocal(otherStore.selectedItem, true); return; }
    if(id == 9) { addToNextLocal(otherStore.selectedItem, false); return; }
    if(id == 10) {
      const { name, dirPath, scope } = otherStore.selectedItem
      router.push({ name: 'localFiles', query: { name, path: dirPath, type: scope } })
      return
    }
  }
  const createAndAdd = async () => {
    const name = String(newPlaylistTitle.value || '').trim()
    const account = userStore.user
    const createOnly = justNewPlaylist.value
    const songId = otherStore.selectedItem?.id
    if (!name || !account?.userId || creatingPlaylist || (!createOnly && !songId)) return

    creatingPlaylist = true
    try {
      const result = await createPlaylist({ name, privacy: isPrivacy.value ? 10 : 0 })
      if (account !== userStore.user) return
      if (result?.code != 200 || !result.id) {
        noticeOpen('创建歌单错误', 2)
        return
      }
      newPlaylistTitle.value = null
      isPrivacy.value = false
      if (createOnly) {
        markPlaylistDetailStale(result.id)
        otherStore.addPlaylistShow = false
        justNewPlaylist.value = false
        noticeOpen('添加成功', 2)
      } else {
        const added = await addToMyPlaylist({ id: result.id, name }, songId)
        if (!added && account === userStore.user) libraryStore.markPlaylistOverviewStale()
      }
    } catch {
      if (account === userStore.user) noticeOpen('创建歌单错误', 2)
    } finally {
      creatingPlaylist = false
    }
  }

  const createCancel = () => {
    if(justNewPlaylist.value) {
      otherStore.addPlaylistShow = false
      justNewPlaylist.value = false
      return
    }
    createActive.value = false
  }
</script>

<template>
  <div ref="menu" id="menu" class="context-menu">
    <div v-if="isMobile && otherStore.contextMenuShow" class="menu-backdrop" @click.stop="otherStore.contextMenuShow = false"></div>
    <div class="menu-container" v-show="otherStore.contextMenuShow" @click.stop>
      <div v-if="isMobile" class="mobile-menu-title">{{ otherStore.selectedItem?.name || '更多操作' }}</div>
      <div class="menu-item">
        <button type="button" class="item" @click="menuOpt(item.id)" v-for="item in menuItems" :key="item.id">{{item.name}}</button>
      </div>
      <button v-if="isMobile" type="button" class="menu-cancel" @click="otherStore.contextMenuShow = false">取消</button>
      <div class="menu-style menu-style1">+</div>
      <div class="menu-style menu-style2">+</div>
      <div class="menu-style menu-style3">+</div>
      <div class="menu-style menu-style4">+</div>
      <div class="menu-style5">MENU</div>
    </div>
    <Transition name="add-fade">
      <div class="add-to-playlist" v-if="otherStore.addPlaylistShow" @click="otherStore.addPlaylistShow = false;createActive = false;newPlaylistTitle = '';">
        <div class="playlist-container" :class="{'playlist-container-newPlaylist': justNewPlaylist}" @click.stop>
          <span class="add-title">{{justNewPlaylist ? '添加歌单' : '添加到我的歌单'}}</span>
          <div class="my-playlist">
            <div class="create-playlist" v-show="!justNewPlaylist" :style="{background: createActive ? 'rgba(53, 53, 53, 0.7)' : 'none'}" @click="createActive = !createActive">
              <div class="list-img">
                <svg t="1671329712143" class="icon" viewBox="-1 -2 1027 1027" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="2116" width="200" height="200"><path d="M939.939489 459.072557 562.339502 459.072557 562.339502 83.519182 462.055494 83.519182 462.055494 459.072557 84.455507 459.072557 84.455507 559.356564 462.055494 559.356564 462.055494 939.003164 562.339502 939.003164 562.339502 559.356564 939.939489 559.356564Z" fill="#ffffff" p-id="2117"></path></svg>
              </div>
              <span class="list-name">创建新歌单并添加</span>
            </div>
            <div class="create-playlist create-playlist-active" :class="{'create-playlist-active2': createActive || justNewPlaylist}">
              <input type="text" v-model="newPlaylistTitle" placeholder="请输入新歌单标题">
              <div class="checkbox" @click="isPrivacy = !isPrivacy">
                <div class="box" :class="{'box-selected': isPrivacy}">
                  <svg t="1671347600812" class="icon" viewBox="-24 -24 1072 1072" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="4196" width="200" height="200"><path d="M155.644361 439.225533 376.468722 660.086733l486.86146-490.229161 95.379301 95.352695-585.574692 588.933183L65.289494 546.298154 155.644361 439.225533 155.644361 439.225533zM155.644361 439.225533" fill="#272636" p-id="4197"></path></svg>
                </div>
                <span class="box-label">设置为隐私歌单</span>
              </div>
              <div class="create-confirm" @click="createAndAdd()">完成</div>
              <div class="create-cancel" @click="createCancel()">取消</div>
            </div>
            <div class="list" @click="addToMyPlaylist(item)" v-show="!justNewPlaylist" v-for="(item, index) in libraryStore.playlistUserCreated">
              <div class="list-img">
                <img :src="(item.coverImgUrl || item.img1v1Url || item.picUrl || item.coverUrl) + '?param=150y150'" alt="">
              </div>
              <span class="list-name">{{(item.name ?? item.title)}}</span>
            </div>
          </div>
          <span class="add-style add-style1"></span>
          <span class="add-style add-style2"></span>
          <span class="add-style add-style3"></span>
          <span class="add-style add-style4"></span>
          <span class="add-style5">ADD</span>
        </div>
      </div>
    </Transition>
  </div>
</template>

<style scoped lang="scss">
  .context-menu{
    position: absolute;
    overflow: hidden;
    .menu-container{
      padding: 18Px 0;
      position: relative;
      background-color: rgb(32, 32, 32);
      transform: translateY(-100%);
      animation: menu-container-in 0.2s cubic-bezier(.3,.79,.55,.99) forwards;
      @keyframes menu-container-in {
        0%{transform: translateY(-100%)}
        100%{transform: translateY(0)}
      }
      .menu-item{
        display: flex;
        flex-direction: column;
        .item{
          border: 0;
          background: transparent;
          padding: 10Px 18Px;
          width: 100%;
          font: 13Px SourceHanSansCN-Bold;
          color: white;
          text-align: left;
          transition: 0.2s;
          z-index: 2;
          &:hover{
            cursor: pointer;
            background-color: rgba(53, 53, 53, 0.7);
          }
          &:active{
            transform: scale(0.95);
          }
          &:first-child{
            padding-top: 8Px;
          }
          &:last-child{
            padding-bottom: 8Px;
          }
        }
      }
      .menu-style{
        position: absolute;
        color: white;
      }
      .menu-style1{
        top: 0;
        left: 3Px;
      }
      .menu-style2{
        top: 0;
        right: 3Px;
      }
      .menu-style3{
        bottom: 0;
        right: 3Px;
      }
      .menu-style4{
        bottom: 0;
        left: 3Px;
      }
      .menu-style5{
        font: 35Px Gilroy-ExtraBold;
        color: rgb(57, 57, 57);
        position: absolute;
        top: 10Px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 1;
      }
    }
    .add-to-playlist{
      width: 100%;
      height: 100%;
      position: fixed;
      top: 0;
      left: 0;
      background-color: rgba(0, 0, 0, 0.05);
      overflow: hidden;
      z-index: 9999;
      .playlist-container{
        width: 0;
        height: 0;
        background-color: rgb(15, 15, 15);
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        animation: playlist-container-in 0.6s 0.3s forwards;
        @keyframes playlist-container-in {
          0%{width: 0;height: 0;}
          50%{width: 300Px;height: 0;}
          100%{width: 300Px;height: 500Px;}
        }
        .add-title{
          display: inline-block;
          padding: 10Px 0;
          font: 16Px SourceHanSansCN-Bold;
          color: white;
          opacity: 0;
          animation: add-title-in 0.3s 0.5s forwards;
          @keyframes add-title-in {
            0%{opacity: 0;}
            100%{opacity: 1;}
          }
        }
        .my-playlist{
          width: 100%;
          height: calc(100% - 44Px);
          overflow: auto;
          &::-webkit-scrollbar{
            display: none;
          }
          .create-playlist, .list{
            padding: 10Px 22Px;
            width: 100%;
            display: flex;
            flex-direction: row;
            align-items: center;
            transition: 0.2s;
            &:hover{
              cursor: pointer;
              background-color: rgba(53, 53, 53, 0.7);
            }
            input{
              padding: 4Px 8Px;
              width: 100%;
              background-color: white;
              outline: none;
              border: 0.5Px solid white;
              background-color: transparent;
              color: white;
              font: 16Px SourceHanSansCN-Bold;
              &::-webkit-input-placeholder{
                font: 12Px Source Han Sans;
                font-weight: bold;
                color: rgb(180, 180, 180);
              }
            }
            .checkbox{
              margin-top: 4Px;
              display: flex;
              flex-direction: row;
              align-items: center;
              .box{
                margin-right: 5Px;
                width: 10Px;
                height: 10Px;
                border: 0.5Px solid white;
                position: relative;
                transition: 0.1s;
                svg{
                  width: 100%;
                  height: 100%;
                  position: absolute;
                  top: 0;
                  left: 0;
                }
              }
              .box-selected{
                background-color: white;
              }
              .box-label{
                font: 12Px SourceHanSansCN-Bold;
                color: white;
              }
            }
            .create-confirm, .create-cancel{
              padding: 4Px 0;
              margin-top: 20Px;
              width: 100%;
              font: 11Px SourceHanSansCN-Bold;
              color: white;
              text-align: center;
              border: 1Px solid white;
              &:hover{
                color: black;
                background-color: white;
              }
            }
            .create-cancel{
              margin-top: 10Px;
            }
            .list-img{
              margin-right: 15Px;
              width: 45Px;
              height: 45Px;
              border: 0.5Px solid rgb(69, 69, 69);
              svg{
                padding: 10Px;
                width: 100%;
                height: 100%;
              }
              img{
                width: 100%;
                height: 100%;
              }
            }
            .list-name{
              font: 14Px SourceHanSansCN-Bold;
              color: white;
            }
          }
          .create-playlist-active{
            padding: 0;
            height: 0;
            display: flex;
            flex-direction: column;
            align-items: flex-start;
            overflow: hidden;
            transition: 0.2s;
          }
          .create-playlist-active2{
            padding: 10Px 22Px;
            height: 160Px;
          }
        }
        .add-style{
          width: 9Px;
          height: 9Px;
          background-color: rgb(247, 247, 247);
          position: absolute;
          opacity: 0;
          animation: add-style-in 0.4s forwards;
          @keyframes add-style-in {
            0%{opacity: 0;}
            10%{opacity: 1;}
            20%{opacity: 0;}
            30%{opacity: 1;}
            40%{opacity: 0;}
            50%{opacity: 1;}
            60%{opacity: 0;}
            70%{opacity: 1;}
            80%{opacity: 0;}
            90%{opacity: 0;}
            100%{opacity: 1;}
          }
        }
        $position: -4Px;
        .add-style1{
          top: $position;
          left: $position;
        }
        .add-style2{
          top: $position;
          right: $position;
        }
        .add-style3{
          bottom: $position;
          right: $position;
        }
        .add-style4{
          bottom: $position;
          left: $position;
        }
        .add-style5{
          font: 55Px Gilroy-ExtraBold;
          color: rgb(37, 37, 37);
          position: absolute;
          top: 10Px;
          left: 20Px;
          z-index: -1;
          opacity: 0;
          animation: add-style5-in 0.3s 0.6s forwards;
          @keyframes add-style5-in {
            0%{opacity: 0;}
            100%{opacity: 1;}
          }
        }
      }
      .playlist-container-newPlaylist{
        animation: playlist-container-in-extra 0.6s 0.3s forwards;
        @keyframes playlist-container-in-extra {
          0%{width: 0;height: 0;}
          50%{width: 300Px;height: 0;}
          100%{width: 300Px;height: 240Px;}
        }
      }
    }
    .add-fade-enter-active {
      transition: 0.2s;
    }
    .add-fade-leave-active {
      transition: 0.1s;
    }

    .add-fade-enter-from,
    .add-fade-leave-to {
      opacity: 0;
    }
  }
</style>
