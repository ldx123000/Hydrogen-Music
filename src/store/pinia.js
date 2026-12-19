import { createApp, watch } from 'vue'
import { createPinia } from 'pinia'
import { persistPlayerStore } from '../shared/playerPersistence'
import { persistSelectedFields } from '../shared/storePersistence'

const pinia = createPinia()
// Pinia 仅在 install 到 Vue 应用实例后才激活插件；这里预绑定确保模块顶层与单测中立即生效。
const app = createApp({})

pinia.use(({ store, options }) => options.persistFields
    ? persistSelectedFields(store, options.persistFields, watch)
    : persistPlayerStore(store, watch))
app.use(pinia)

export default pinia
