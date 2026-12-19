import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { resolve } from 'node:path'
import packageJson from '../../package.json'

export default defineConfig({
  plugins: [vue()],
  base: './',
  define: { __APP_VERSION__: JSON.stringify(packageJson.version) },
  resolve: {
    // 共享源码也必须使用 Android 安装的依赖，特别是 Vue 和 Pinia 的单例。
    dedupe: [
      'vue', 'vue-router', 'pinia', 'axios', 'howler', 'js-cookie', 'opencc-js',
      'music-metadata', 'nanoid', 'plyr', 'qrcode', 'vue-slider-component', 'vue-virtual-scroller',
    ],
    alias: {
      '@': resolve(__dirname, 'src'),
      '@shared': resolve(__dirname, '../../src'),
      '@plyr': resolve(__dirname, 'node_modules/plyr/dist'),
    },
  },
  build: {
    target: 'es2018',
    minify: 'terser',
    terserOptions: {
      compress: { drop_console: true, drop_debugger: true },
      format: { comments: false },
    },
    chunkSizeWarningLimit: 1000,
  },
  server: {
    fs: { allow: [resolve(__dirname, '../..')] },
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:36531',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/api/, ''),
      },
    },
  },
  preview: { port: 4174, strictPort: true },
})
