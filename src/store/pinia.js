import { createApp, watch } from 'vue'
import { createPinia } from 'pinia'
import piniaPluginPersistedstate from 'pinia-plugin-persistedstate'
import { persistPlayerStore } from '../shared/playerPersistence'

const pinia = createPinia()
const app = createApp()

pinia.use(piniaPluginPersistedstate)
pinia.use(({ store }) => persistPlayerStore(store, watch))
app.use(pinia)

export default pinia
