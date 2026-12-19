<script setup>
  import { onActivated, onBeforeUnmount, onMounted, nextTick, ref, watch } from 'vue'
  import router from '../router/router'
  import { loadLibraryPages } from '@shared/utils/libraryPages'
  import { getUserSubAlbum } from '@shared/api/album'
  import { getUserSubArtists } from '@shared/api/artist'
  import { getUserSubMV } from '@shared/api/mv'
  import { useUserStore } from '@shared/store/userStore'
  import { getDjSubList } from '@shared/api/dj'
  import { useDjStore } from '@shared/store/djStore'
  import { useLibraryStore } from '@shared/store/libraryStore'
  import { useLocalStore } from '@shared/store/localStore'
  import { resolveFavoritePlaylistMeta } from '@shared/utils/favoritePlaylist'
  import { storeToRefs } from 'pinia'
  import { scanMusic } from '@shared/utils/locaMusic.js'

  const userStore = useUserStore()
  const { user } = storeToRefs(userStore)
  const libraryStore = useLibraryStore()
  const djStore = useDjStore()
  const { changeLibraryList, loadPlaylistOverview } = libraryStore
  const { libraryList, libraryListAlbum, libraryListAritist, listType1, listType2, playlistOverviewVersion, playlistOverviewRefreshSilent } = storeToRefs(libraryStore)
  const localStore = useLocalStore()

  const typeTracker = ref(0)
  const option = ref(0)
  const typeOne = ref(0)
  const typeTwo = ref(0)
  const typeThree = ref(0)
  const typeFour = ref(0)
  const lastLoadedUserId = ref(null)
  const lastHandledPlaylistOverviewVersion = ref(playlistOverviewVersion.value)
  const subscriptionPages = [getUserSubAlbum, getUserSubArtists, getUserSubMV, getDjSubList]
  let libraryRequestToken = 0

  function getCurrentUserId() {
    const userId = user.value?.userId
    return userId == null || userId === '' ? null : String(userId)
  }

  function isLibraryRequestActive(requestToken, requestUserId) {
    return requestToken === libraryRequestToken && getCurrentUserId() === requestUserId
  }

  function clearAccountLibraryLists() {
    libraryList.value = null
    libraryListAlbum.value = null
    libraryListAritist.value = null
  }

  function syncFavoritePlaylistTrackCount() {
    if (!Array.isArray(userStore.likelist)) return

    const favoritePlaylist = resolveFavoritePlaylistMeta(libraryStore.playlistUserCreated, user.value?.userId)
    const playlistId = userStore.favoritePlaylistId || favoritePlaylist?.id
    if (!playlistId) return

    libraryStore.setPlaylistOverviewTrackCount(playlistId, userStore.likelist.length)
  }

  async function refreshCurrentSection(options = {}) {
    const requestUserId = getCurrentUserId()
    const requestToken = ++libraryRequestToken
    const isActive = () => isLibraryRequestActive(requestToken, requestUserId)
    const section = option.value
    const tab = [typeOne, typeTwo, typeThree, typeFour][section].value
    const switchingPlaylistTab = section === 0 && listType1.value === 0 && listType2.value !== tab
    if (listType1.value !== section || listType2.value !== tab) libraryList.value = null
    listType1.value = section
    listType2.value = tab

    if (section === 0 || section === 1) {
      if (!requestUserId || userStore.localOnlyMode) {
        clearAccountLibraryLists()
        return false
      }
      try {
        if (section === 0) {
          const loaded = await loadPlaylistOverview({ ...options, reuse: switchingPlaylistTab })
          if (!loaded || !isActive()) return false
          syncFavoritePlaylistTrackCount()
          lastHandledPlaylistOverviewVersion.value = playlistOverviewVersion.value
          changeLibraryList(tab)
        } else {
          const list = await loadLibraryPages(subscriptionPages[tab], isActive)
          if (!list || !isActive()) return false
          libraryList.value = tab === 2 ? list.map(item => ({ ...item, id: item.vid })) : list
          if (tab === 0) libraryListAlbum.value = list
          if (tab === 1) libraryListAritist.value = list
        }
        lastLoadedUserId.value = requestUserId
      } catch (error) {
        if (!isActive()) return false
        console.error('加载音乐库列表失败:', error)
        if (!options.silent) libraryList.value = null
        return false
      }
    }

    const scroll = document.getElementById('libraryListScroll')
    if (scroll && !options.silent) scroll.scrollTop = 0
    return true
  }

  function changeTracker(num) {
    option.value = num
    typeTracker.value = num
    void refreshCurrentSection()
    // 切换后文字宽度不变，但保险起见重新量一次
    void nextTick(syncTracker)
  }

  /* ---------------------------------------------------------------- 顶部标签指示条
     组件里 tracker0~3 是**写死的像素位置**（width 32/32/64/64Px，left 4/57/110/193Px），
     这套数值是按桌面端字号量出来的。手机上字号与字体度量不同，
     实测标签实际位置 l=19/63/107/181、宽 30/30/60/60，
     于是指示条整体右偏（"本地管理"偏了 26px）且比标签宽 4px。
     这里改成按标签的真实几何动态定位，任何字号/语言下都能对齐。 */
  const typeOptionRef = ref(null)
  const trackerBoxRef = ref(null)
  const trackerStyle = ref({ left: '0px', width: '0px', opacity: '0' })

  const syncTracker = () => {
    const container = typeOptionRef.value
    const box = trackerBoxRef.value
    if (!container || !box) return
    const spans = Array.from(container.querySelectorAll('.option'))
    // 标签顺序与 typeTracker 编号一致：歌单0 收藏1 下载管理2 本地管理3
    const el = spans[typeTracker.value]
    if (!el) { trackerStyle.value = { left: '0px', width: '0px', opacity: '0' }; return }
    // 注意：标签和指示条分属不同元素，offsetParent 不同（标签挂在 mainWindow，
    // 指示条挂在 .option-tracker，二者相差 14px），直接用 offsetLeft 会整体右偏。
    // 统一换算到视口坐标再求相对位移，任何层级/内边距下都对齐。
    const boxRect = box.getBoundingClientRect()
    const elRect = el.getBoundingClientRect()
    trackerStyle.value = {
      left: (elRect.left - boxRect.left) + 'px',
      width: elRect.width + 'px',
      opacity: '1',
    }
  }

  let trackerResizeObserver = null
  onMounted(async () => {
    await nextTick()
    syncTracker()
    // 字体加载完成、屏幕旋转、窗口尺寸变化都会改变标签宽度，跟着量
    if (typeof ResizeObserver !== 'undefined' && typeOptionRef.value) {
      trackerResizeObserver = new ResizeObserver(() => syncTracker())
      trackerResizeObserver.observe(typeOptionRef.value)
    }
  })
  onBeforeUnmount(() => {
    trackerResizeObserver?.disconnect()
    trackerResizeObserver = null
  })
  watch([typeTracker, option], () => { void nextTick(syncTracker) })

  function changeType(num) {
    if (option.value == 0) {
        typeOne.value = num
    } else if (option.value == 1) {
        typeTwo.value = num
    } else if (option.value == 2) {
        typeThree.value = num
    } else if (option.value == 3) {
        typeFour.value = num
    }
    void refreshCurrentSection()
  }

  const refreshLocal = () => {
    localStore.isRefreshLocalFile = true
    if(listType1.value == 2 && listType2.value == 1) {scanMusic({type:'downloaded',refresh:true});}
    if(listType1.value == 3) {scanMusic({type:'local',refresh:true});}
    router.push('/mymusic')
  }

  watch(
    () => userStore.localOnlyMode,
    enabled => {
      changeTracker(enabled ? 3 : 0)
    }
  )

  watch(
    () => user.value?.userId ?? null,
    (nextUserId, previousUserId) => {
      if (nextUserId === previousUserId) return
      lastLoadedUserId.value = null
      clearAccountLibraryLists()
      if (option.value == 0 || option.value == 1) {
        void refreshCurrentSection()
      }
    }
  )

  watch(
    () => [userStore.favoritePlaylistId, Array.isArray(userStore.likelist) ? userStore.likelist.length : null],
    syncFavoritePlaylistTrackCount
  )

  watch(
    () => playlistOverviewVersion.value,
    version => {
      if (version === lastHandledPlaylistOverviewVersion.value) return
      if (option.value != 0) return
      void refreshCurrentSection({ silent: playlistOverviewRefreshSilent.value })
    }
  )

  watch(() => djStore.subscriptionChange, () => {
    if (option.value === 1 && typeTwo.value === 3) void refreshCurrentSection({ silent: true })
  })

  onActivated(() => {
    const currentUserId = getCurrentUserId()
    const needsUserReload = (option.value == 0 || option.value == 1) && currentUserId && lastLoadedUserId.value !== currentUserId
    const needsPlaylistOverviewReload = option.value == 0 && playlistOverviewVersion.value !== lastHandledPlaylistOverviewVersion.value
    if (needsUserReload || needsPlaylistOverviewReload) {
      void refreshCurrentSection({ silent: needsPlaylistOverviewReload && playlistOverviewRefreshSilent.value })
    }
  })

  changeTracker(userStore.localOnlyMode ? 3 : 0)
</script>

<template>
  <div>
    <div class="library-type">
        <div class="type-one">
            <div class="type-option" ref="typeOptionRef">
            <span v-if="!userStore.localOnlyMode" class="option" :class="{'option-selected': option == 0}" @click="changeTracker(0)" id="myPlaylist">歌单</span>
            <span v-if="!userStore.localOnlyMode" class="option" :class="{'option-selected': option == 1}" @click="changeTracker(1)">收藏</span>
            <span v-if="!userStore.localOnlyMode" class="option" :class="{'option-selected': option == 2}" @click="changeTracker(2)">下载管理</span>
            <span class="option" :class="{'option-selected': option == 3}" @click="changeTracker(3)">本地管理</span>
            </div>
            <div class="option-tracker" ref="trackerBoxRef">
            <div class="tracker-line"></div>
            <div class="tracker" :style="trackerStyle"></div>
            </div>
        </div>
        <div class="type-two">
            <div class="type-option">
                <span v-show="option == 0" class="option" :class="{'option-selected': typeOne == 0}" @click="changeType(0)">我创建的</span>
                <span v-show="option == 0" class="option" :class="{'option-selected': typeOne == 1}" @click="changeType(1)">我收藏的</span>
                <span v-show="option == 1" class="option" :class="{'option-selected': typeTwo == 0}" @click="changeType(0)">专辑</span>
                <span v-show="option == 1" class="option" :class="{'option-selected': typeTwo == 1}" @click="changeType(1)">歌手</span>
                <span v-show="option == 1" class="option" :class="{'option-selected': typeTwo == 2}" @click="changeType(2)">MV</span>
                <span v-show="option == 1" class="option" :class="{'option-selected': typeTwo == 3}" @click="changeType(3)">电台</span>
                <span v-show="option == 2" class="option" :class="{'option-selected': typeThree == 0}" @click="changeType(0)">正在下载</span>
                <span v-show="option == 2" class="option" :class="{'option-selected': typeThree == 1}" @click="changeType(1)">下载完成</span>
                <span v-show="option == 3" class="option" :class="{'option-selected': typeFour == 0}" @click="changeType(0)">全部</span>
                <span v-show="option == 3" class="option" :class="{'option-selected': typeFour == 1}" @click="changeType(1)">专辑</span>
                <span v-show="option == 3" class="option" :class="{'option-selected': typeFour == 2}" @click="changeType(2)">歌手</span>
            </div>
            <span class="refresh" @click="refreshLocal()" v-show="(listType1 == 2 && listType2 == 1 && localStore.canDownload) || (listType1 == 3 && localStore.localFolderSettings.length != 0)">刷新</span>
        </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
  .library-type{
    height: 50Px;
    .type-one{
        .type-option{
            padding-left: 5Px;
            display: flex;
            span{
                margin-right: 20Px;
                font: 16Px SourceHanSansCN-Bold;
                color: rgb(78, 78, 78);
                white-space: nowrap;
                transition: 0.2s;
                &:hover{
                    cursor: pointer;
                    // color: black;
                }
            }
            .option-selected{
                color: black;
            }
        }
        .option-tracker{
            width: 100%;
            height: 3Px;
            position: relative;
            .tracker-line{
                width: 100%;
                height: 0.1Px;
                background-color: rgb(111, 111, 111);
                position: absolute;
                top: 50%;
                transform: translateY(-50%);
            }
            .tracker{
                height: 3Px;
                background-color: black;
                position: absolute;
                top: 50%;
                transform: translateY(-50%);
                transition: 0.3s;
            }
            .tracker0{
                width: 32Px;
                left: 4Px;
            }
            .tracker1{
                width: 32Px;
                left: 57Px;
            }
            .tracker2{
                width: 64Px;
                left: 110Px;
            }
            .tracker3{
                width: 64Px;
                left: 193Px;
            }
            .tracker-local-only{
                left: 4Px;
            }
        }
    }
    .type-two{
        margin-top: 4Px;
        padding-left: 5Px;
        display: flex;
        justify-content: space-between;
        align-items: center;
        .type-option{
            display: flex;
            flex-direction: row;
        }
        span{
            margin-right: 10Px;
            font: 12Px SourceHanSansCN-Bold;
            font-weight: bold;
            color: rgb(78, 78, 78);
            white-space: nowrap;
            // transition: 0.2s;
            &:hover{
            cursor: pointer;
            // color: black;
            }
        }
        .option-selected{
            color: black;
        }
        .library-edit{
            margin-right: 6Px;
            position: relative;
            right: 0;
            }
        }
        .refresh{
            &:hover{
                color: black;
            }
        }
    }

  :global(html.dark .library-type .type-option .option) {
    color: var(--muted-text) !important;
    -webkit-text-fill-color: var(--muted-text) !important;
  }

  :global(html.dark .library-type .type-option .option-selected) {
    color: var(--text) !important;
    -webkit-text-fill-color: var(--text) !important;
  }

  :global(html.dark .library-type .type-one .option-tracker .tracker-line) {
    background-color: var(--border) !important;
  }

  :global(html.dark .library-type .type-one .option-tracker .tracker) {
    background-color: var(--text) !important;
  }

  :global(html.dark .library-type .refresh:hover) {
    color: var(--text) !important;
    -webkit-text-fill-color: var(--text) !important;
  }
</style>
