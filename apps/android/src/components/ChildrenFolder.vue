<script setup>
  import { useRouter } from 'vue-router'
  import { useOtherStore } from '@shared/store/otherStore'
  import { addLocalMusicTOList } from '@shared/utils/player/lazy'
  import { useIsMobile } from '../composables/useIsMobile'

  const props = defineProps({ folderChildren: Array, type: String, root: Boolean })
  const router = useRouter()
  const otherStore = useOtherStore()
  const isMobile = useIsMobile()

  const isFolder = item => item.type === 'folder' || item.children?.length > 0
  const isSelectedFolder = item => {
    const { name, path } = router.currentRoute.value.query
    return path ? path === item.dirPath : name === item.name
  }
  const openChildren = item => { item.show = !item.show }

  const onRowClick = item => {
    if (!isFolder(item)) {
      const songs = props.folderChildren.filter(child => !isFolder(child))
      return addLocalMusicTOList('local', songs, item.id, songs.indexOf(item))
    }
    if (isMobile.value && item.children?.length) return openChildren(item)
    if (isSelectedFolder(item)) return router.push('/mymusic')
    router.push({ name: 'localFiles', query: { name: item.name, path: item.dirPath, type: props.type } })
  }

  const openFolderMenu = (event, item) => {
    const folder = isFolder(item)
    otherStore.selectedItem = folder ? { name: item.name, dirPath: item.dirPath, scope: props.type } : item
    otherStore.menuTree = folder ? otherStore.tree6 : otherStore.tree4
    otherStore.contextMenuPosition = { x: event.clientX, y: event.clientY }
    otherStore.contextMenuShow = true
  }
</script>

<template>
    <div v-for="item in props.folderChildren" :key="item.dirPath" class="list-item"
         :class="{ 'list-item-root': props.root, 'list-item-open': item.show && item.children?.length, 'list-item-selected': isSelectedFolder(item) }"
         @click.stop="onRowClick(item)" @contextmenu.prevent.stop="openFolderMenu($event, item)">
        <div class="folder" >
            <div class="folder-img">
                <svg t="1671777626561" class="icon" viewBox="98 77 870 870" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="2336" width="200" height="200"><path d="M418.133333 298.666667l-42.666666-42.666667H213.333333v512h640V298.666667H418.133333zM896 298.666667v512H170.666667V213.333333h226.133333l42.666667 42.666667H896v42.666667z m-298.666667 341.333333h170.666667v42.666667h-170.666667v-42.666667z" fill="#000000" p-id="2337"></path></svg>
            </div>
            <div class="folder-name">
                <span class="name">{{ item.name }}</span>
            </div>
            <div class="folder-more" @click.stop="openChildren(item)" :class="{'folder-more-open': item.show}" v-if="(item.children || []).length != 0">
                <svg t="1671783136987" class="icon" viewBox="303 265 461 461" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="3068" width="200" height="200"><path d="M533.333333 605.866667L341.333333 413.866667l29.866667-29.866667 162.133333 162.133333L695.466667 384l29.866666 29.866667-192 192z" fill="#000000" p-id="3069"></path></svg>
            </div>
        </div>
        <Transition name="children">
            <div class="children-folder" v-if="item.show && item.children?.length">
                <ChildrenFolder :folderChildren="item.children" :type="props.type"></ChildrenFolder>
            </div>
        </Transition>
    </div>
</template>

<style scoped lang="scss">
  .list-item-open{
    background-color: rgba(0, 0, 0, 0.02);
  }
  .list-item-selected{
    background-color: rgba(0, 0, 0, 0.05) !important;
    box-shadow: inset 0 0 0 0.5Px black;

  }
  .list-item{
    transition: 0.1s;

    width: 100%;
    height: 100%;
    padding: 8Px 8Px;
    &:hover{
        background-color: rgba(0, 0, 0, 0.02);
    }
    .folder{
        width: 100%;
        height: 100%;
        display: flex;
        flex-direction: row;
        align-items: center;
        .folder-img{
            margin-right: 10Px;
            width: 25Px;
            height: 25Px;
            svg{
                width: 100%;
                height: 100%;
            }
        }
        .folder-name{
            width: calc(100% - 65Px);
            .name{
                font: 13Px SourceHanSansCN-Bold;
                color: black;
                text-align: left;
                overflow: hidden;
                display: -webkit-box;
                -webkit-box-orient: vertical;
                -webkit-line-clamp: 1;
                word-break: break-all;
            }
        }
        .folder-more{
            width: 30Px;
            height: 30Px;
            transition: 0.2s;
            opacity: 0.6;
            &:hover{
                opacity: 1;
                transition: 0.3s;
            }
            svg{
                width: 100%;
                height: 100%;
            }
        }
        .folder-more-open{
            transform: rotate(180deg);
        }
    }
    &.list-item-root {
        height: auto;
        overflow: hidden;
        cursor: pointer;
        > .folder {
            height: auto;
            .folder-img { width: 30Px; height: 30Px; }
            .folder-name { width: calc(100% - 75Px); }
            .folder-name .name { font-size: 14Px; }
            .folder-more { width: 35Px; height: 35Px; }
        }
    }
    .children-enter-active,
    .children-leave-active {
        transition: 0.1s;
    }

    .children-enter-from,
    .children-leave-to {
        transform: scale(0.95);
        opacity: 0;
    }
  } 
</style>
