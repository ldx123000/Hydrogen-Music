<script setup>
  import { computed, ref, watch, inject } from 'vue'
  import { RecycleScroller } from 'vue-virtual-scroller'
  import 'vue-virtual-scroller/dist/vue-virtual-scroller.css'
  import { useUserStore } from '../store/userStore'
  import { getCloudFileId } from '../store/cloudStore'
  import { formatTime } from '../utils/time'
  import { dialogOpen, noticeOpen } from '../utils/dialog'
  import { deleteCloudSong } from '../api/cloud'
  import { addToList, playQueueSelection } from '../utils/player/lazy'
  import { getSongCoverUrl, withCoverParam } from '../utils/coverBackdrop'
  import { markCloudDiskSong } from '../utils/player/lyricFallback'
  import { useLocalStore } from '../store/localStore'
  const playbackRowEvent = inject('playbackRowEvent', 'dblclick')

  const props = defineProps({
    items: {
      type: Array,
      default: () => [],
    },
    categoryKey: {
      type: [Number, String],
      default: 1,
    },
    categoryName: {
      type: String,
      default: '全部',
    },
  })

  const emit = defineEmits(['refresh'])

  const userStore = useUserStore()
  const localStore = useLocalStore()

  const selectedFileIds = ref(new Set())
  const rows = computed(() => {
    if (!Array.isArray(props.items)) return []
    return props.items.map((item, index) => {
      const songId = String(item?.simpleSong?.id ?? '')
      const fileId = songId ? getCloudFileId(item) : ''
      const title = item?.songName || item?.simpleSong?.name || item?.fileName || '未知文件'
      const fileName = String(item?.fileName || '').trim()
      return {
        item,
        songId,
        fileId,
        key: fileId || `cloud-${index}`,
        // 封面高 40px。最后一行无需分隔线和上下间隔。
        rowHeight: index === props.items.length - 1 ? 40 : 61,
        title,
        secondaryName: fileName && fileName !== String(title).trim() ? `(${fileName})` : '',
        get cover() { return withCoverParam(getSongCoverUrl(item?.simpleSong), 90) },
      }
    })
  })
  const hasSelection = computed(() => selectedFileIds.value.size != 0)
  const emptyTitle = computed(() => `${props.categoryName || '当前分类'}暂无文件`)

  watch(() => props.categoryKey, () => {
    clearSelect()
  })

  watch(rows, items => {
    if (!hasSelection.value) return
    const visibleFileIds = new Set(items.map(row => row.fileId))
    for (const id of selectedFileIds.value) {
      if (!visibleFileIds.has(id)) selectedFileIds.value.delete(id)
    }
  })

  function fileEdit(fileId) {
    if (!fileId) return
    if (!selectedFileIds.value.delete(fileId)) selectedFileIds.value.add(fileId)
  }

  function clearSelect() {
    selectedFileIds.value.clear()
  }

  function getSelectedSongs() {
    return rows.value
      .filter(row => selectedFileIds.value.has(row.fileId))
      .map(getPlayableCloudSong)
      .filter(Boolean)
  }

  function getPlayableCloudSong({ item }) {
    return markCloudDiskSong(item?.simpleSong, item)
  }

  function downloadFile() {
    const selectedSongs = getSelectedSongs()
    if (selectedSongs.length == 0) return
    localStore.updateDownloadList(selectedSongs)
    clearSelect()
  }

  let deleting = false
  function deleteFileConfirm() {
    const account = userStore.user
    if (deleting || !account?.userId || !hasSelection.value) return
    const ids = [...selectedFileIds.value]
    dialogOpen('确认删除', '您确定要从云盘中删除歌曲吗？', async confirmed => {
      if (!confirmed || deleting || account !== userStore.user || !ids.every(id => selectedFileIds.value.has(id))) return
      deleting = true
      try {
        const result = await deleteCloudSong({ id: ids.join(',') })
        if (account !== userStore.user) return
        if (result?.code != 200) return noticeOpen('删除失败', 2)
        ids.forEach(id => selectedFileIds.value.delete(id))
        emit('refresh', { force: true })
      } catch {
        if (account === userStore.user) noticeOpen('删除失败', 2)
      } finally {
        deleting = false
      }
    })
  }

  async function play(fileId) {
    const playableItems = rows.value.filter(row => row.songId)
    const playIndex = playableItems.findIndex(row => row.fileId === fileId)
    if (playIndex === -1) return

    addToList('cloud', playableItems.map(getPlayableCloudSong), { id: 'cloud' }, { persist: false })
    await playQueueSelection(playableItems[playIndex].songId, playIndex)
  }
</script>

<template>
  <div class="file-container">
    <RecycleScroller v-if="rows.length" class="file-list" :class="{ 'file-list-selected': hasSelection }"
      :items="rows" key-field="key" size-field="rowHeight" v-slot="{ item: row, index }">
        <div class="list-item" :class="{ 'last-row': index === rows.length - 1 }" @[playbackRowEvent]="play(row.fileId)">
          <div class="item-info">
            <div class="item-img" :class="{ disabled: !row.songId }" @click.stop="fileEdit(row.fileId)">
              <img v-if="row.cover" v-lazy :src="row.cover" alt="">
              <div v-else class="item-img-empty">NO COVER</div>
            </div>
            <div class="info">
              <div class="item-name">{{ row.title }}
                <span class="item-name2" v-if="row.secondaryName">&nbsp;{{ row.secondaryName }}</span>
              </div>
              <div class="item-other">
                <span class="item-time">{{ formatTime(row.item.addTime, 'YYYY-MM-DD HH:mm:ss') }}</span>
                <span class="item-size">{{ (Number(row.item.fileSize || 0) / 1024 / 1024).toFixed(1) }}MB</span>
              </div>
            </div>
          </div>
          <div
            v-if="row.songId"
            class="item-check"
            :class="{ 'item-check-selected': selectedFileIds.has(row.fileId) }"
            @click.stop="fileEdit(row.fileId)"
          >
            <svg t="1671452723182" class="icon" viewBox="-150 -387 1798 1798" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="1965" width="200" height="200"><path d="M618.396098 1024L0 403.605854l140.862439-141.861464 477.533659 479.531708L1357.674146 0 1498.536585 140.862439l-880.140487 883.137561z" p-id="1966" fill="#ffffff"></path></svg>
          </div>
        </div>
    </RecycleScroller>
    <div v-else class="file-list">
      <div class="file-empty">
        <span class="empty-title">{{ emptyTitle }}</span>
      </div>
    </div>
    <div class="file-edit" :class="{ 'file-edit-selected': hasSelection }">
      <div class="edit-item" @click="clearSelect()">
        <svg t="1669029682779" class="icon" viewBox="37 37 950 950" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="6239" width="200" height="200"><path d="M837.665426 907.48291 139.516188 907.48291c-12.852708 0-23.272495-10.419786-23.272495-23.272495L116.243694 186.062201c0-12.852708 10.419786-23.272495 23.272495-23.272495l442.156917 0c12.852708 0 23.272495 10.419786 23.272495 23.272495s-10.419786 23.272495-23.272495 23.272495L162.788683 209.334696l0 651.605273 651.605273 0L814.393955 442.043258c0-12.852708 10.419786-23.272495 23.272495-23.272495s23.272495 10.418762 23.272495 23.272495l0 442.168181C860.937921 897.064147 850.518134 907.48291 837.665426 907.48291z" p-id="6240"></path><path d="M395.758354 651.80904c-5.955334 0-11.911692-2.272161-16.456013-6.815458-9.087618-9.088642-9.087618-23.824407 0-32.91305l488.745937-488.745937c9.089666-9.088642 23.824407-9.088642 32.912026 0 9.088642 9.087618 9.088642 23.823383 0.001024 32.912026L412.214367 644.993582C407.670046 649.536879 401.714712 651.80904 395.758354 651.80904z" p-id="6241"></path></svg>
        <span class="item-name">全部取消</span>
      </div>
      <div class="edit-item" @click="downloadFile()">
        <svg t="1669030443895" class="icon" viewBox="-35 -41 1106 1106" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="10347" width="200" height="200"><path d="M921.6 563.2c-9.6-9.6-25.6-9.6-35.2 0L544 896l0-822.4c0-12.8-9.6-22.4-25.6-22.4s-25.6 9.6-25.6 22.4L492.8 896l-342.4-339.2c-9.6-9.6-25.6-9.6-35.2 0-9.6 9.6-9.6 22.4 0 32l384 377.6c6.4 6.4 12.8 6.4 19.2 6.4 0 0 0 0 0 0 3.2 0 3.2 0 6.4 0 0 0 0 0 3.2 0 3.2 0 6.4-3.2 9.6-6.4l380.8-371.2C931.2 588.8 931.2 572.8 921.6 563.2z" p-id="10348"></path></svg>
        <span class="item-name">下载</span>
      </div>
      <div class="edit-item" @click="deleteFileConfirm()">
        <svg t="1669033713486" class="icon" viewBox="105 105 815 815" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="11464" width="200" height="200"><path d="M851.416 217.84l-45.256-45.248L512 466.744l-294.152-294.16-45.256 45.256L466.744 512l-294.152 294.16 45.248 45.256L512 557.256l294.16 294.16 45.256-45.256L557.256 512z" fill="#272536" p-id="11465"></path></svg>
        <span class="item-name">删除</span>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
  .file-container{
    height: 100%;
    display: flex;
    flex-direction: row;
    position: relative;
    .file-list{
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: column;
        overflow: auto;
        transition: 0.3s;
        &::-webkit-scrollbar{
            display: none;
        }
        .list-item{
            width: 100%;
            margin-bottom: 10Px;
            padding-bottom: 10Px;
            border-bottom: 1Px solid black;
            display: flex;
            flex-direction: row;
            justify-content: space-between;
            align-items: center;
            &.last-row{
                margin-bottom: 0;
                padding-bottom: 0;
                border-bottom: none;
            }
            .item-info{
                width: 95%;
                display: flex;
                flex-direction: row;
                align-items: center;
                .item-img{
                    margin-right: 10PX;
                    width: 40Px;
                    height: 40Px;
                    border: 0.5Px solid rgba(0, 0, 0, 0.1);
                    overflow: hidden;
                    &.disabled{
                        cursor: default;
                    }
                    &:not(.disabled){
                        cursor: pointer;
                    }
                    img{
                        width: 100%;
                        height: 100%;
                    }
                    .item-img-empty{
                        width: 100%;
                        height: 100%;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        background: rgba(0, 0, 0, 0.06);
                        font: 8Px Geometos;
                        color: rgba(0, 0, 0, 0.55);
                    }
                }
                .info{
                    width: calc(100% - 40Px - 10Px);
                    text-align: left;
                    .item-name{
                        font: 15Px SourceHanSansCN-Bold;
                        color: black;
                        overflow: hidden;
                        display: -webkit-box;
                        -webkit-box-orient: vertical;
                        -webkit-line-clamp: 1;
                        word-break: break-all;
                        .item-name2{
                            font: 12Px SourceHanSansCN-Bold;
                            color: rgb(110, 110, 110);
                        }
                    }
                    .item-other{
                        font: 10Px Geometos;
                        color: rgb(123, 123, 123);
                        .item-time{
                            margin-right: 10Px;
                        }
                    }
                }
            }
            .item-check{
                width: 10Px;
                height: 10Px;
                border: 1Px solid black;
                position: relative;
                &:hover{
                    cursor: pointer;
                }
                svg{
                    width: 100%;
                    height: 100%;
                    position: absolute;
                    top: 0;
                    left: 0;
                    opacity: 0;
                }
            }
            .item-check-selected{
                background-color: black;
                svg{
                    opacity: 1;
                }
            }
        }
        .file-empty{
            width: 100%;
            height: 100%;
            min-height: 180Px;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            color: black;
            .empty-title{
                font: 18Px SourceHanSansCN-Bold;
            }
        }
    }
    .file-list-selected{
        width: calc(100% - 110Px);
        transition: 0.3s;
    }
    .file-edit{
        padding-top: 10Px;
        position: absolute;
        right: -140Px;
        transition: 0.3s;
        .edit-item{
            margin-bottom: 15Px;
            display: flex;
            flex-direction: row;
            justify-content: start;
            align-items: center;
            transition: 0.2s;
            &:hover{
                cursor: pointer;
                opacity: 0.5;
            }
            .icon{
                margin-right: 8Px;
                width: 22Px;
                height: 22Px;
            }
            .item-name{
                font: 16Px SourceHanSansCN-Bold;
                color: black;
                white-space: nowrap;
            }
        }
    }
    .file-edit-selected{
        right: -10Px;
    }
  }
</style>
