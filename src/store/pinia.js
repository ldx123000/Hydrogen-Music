import { createApp, watch } from 'vue'
import { createPinia } from 'pinia'
import { persistPlayerStore } from '../shared/playerPersistence'
import { persistSelectedFields } from '../shared/storePersistence'

const pinia = createPinia()
const app = createApp()

pinia.use(({ store, options }) => options.persistFields
    ? persistSelectedFields(store, options.persistFields, watch)
    : persistPlayerStore(store, watch))
app.use(pinia)

export default pinia
