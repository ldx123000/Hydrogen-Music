<script setup>
  import { storeToRefs } from 'pinia'
  import ChildrenFolder from './ChildrenFolder.vue'
  import LocalMusicClassify from '@shared/components/LocalMusicClassify.vue'
  import { useLibraryStore } from '@shared/store/libraryStore'

  const { listType1, listType2 } = storeToRefs(useLibraryStore())
  const props = defineProps(['folderlist', 'classifylist', 'type'])
</script>

<template>
  <div class="local-music-list">
    <div class="list-container">
      <div class="list-folder" v-show="listType1 == 3 && listType2 == 0 || listType1 == 2 && listType2 == 1">
        <ChildrenFolder :folderChildren="props.folderlist" :type="props.type" root />
      </div>
      <div class="list-albums" v-if="props.type == 'local'" v-show="listType1 == 3 && listType2 == 1">
        <LocalMusicClassify :classifyData="props.classifylist.albums"></LocalMusicClassify>
      </div>
      <div class="list-artists" v-if="props.type == 'local'" v-show="listType1 == 3 && listType2 == 2">
        <LocalMusicClassify :classifyData="props.classifylist.artists"></LocalMusicClassify>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
  .local-music-list{
    width: 100%;
    height: 100%;
    .list-container{
      width: 100%;
      height: 100%;
      .list-folder{
        display: flex;
        flex-direction: column;
      }
      .list-albums, .list-artists{
        height: 100%;
      }
    }
  }
</style>
