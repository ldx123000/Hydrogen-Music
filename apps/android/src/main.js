// 部分系统 WebView 缺少共享设置、曲库和标签解析器用到的 API。
import 'core-js/modules/es.object.has-own'
import 'core-js/modules/es.array.at'
import 'core-js/modules/es.array.find-last'
import 'core-js/modules/web.structured-clone'
// 创建 store 之前先注入 windowApi。
import './utils/webBridge'
import { createApp } from 'vue'
import { installLogSanitizer } from '@shared/shared/logSanitizer.mjs'
import App from './App.vue'
import router from './router/router.js'
import pinia from '@shared/store/pinia'
import lazy from '@shared/utils/lazy'
import '@shared/assets/css/style.css'
import '@shared/assets/css/reset.css'
import '@shared/assets/css/common.css'
import '@shared/assets/css/fonts.css'
import './assets/css/theme.css'
import './assets/css/mobile.css'
import { initTheme } from '@shared/utils/theme'
import { init } from '@shared/utils/initApp'
import { installCoverRetry } from './utils/coverRetry'

installLogSanitizer()
installCoverRetry()

const app = createApp(App)
app.use(router)
app.use(pinia)
app.directive('lazy', lazy)
// Initialize theme before app renders
initTheme()
app.mount('#app')

void init().catch(error => console.error('初始化应用失败', error))

// Prevent default browser file open on drag/drop globally
window.addEventListener('dragover', (e) => {
  e.preventDefault()
})
window.addEventListener('drop', (e) => {
  e.preventDefault()
})
