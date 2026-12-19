#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const root = path.resolve(__dirname, '..')
const { version } = require('../../../package.json')
const mode = process.argv[2]
const tasks = { debug: ':app:assembleDebug', release: ':app:assembleRelease' }
if (mode !== 'sync' && mode !== 'api' && !tasks[mode]) {
  throw new Error('Usage: node scripts/build-android.cjs api|sync|debug|release')
}

function run(command, args, cwd = root, shell = false) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status || 1)
}

if (mode === 'release') {
  for (const key of ['ANDROID_KEYSTORE_PATH', 'ANDROID_KEYSTORE_PASSWORD', 'ANDROID_KEY_ALIAS', 'ANDROID_KEY_PASSWORD']) {
    if (!process.env[key]) throw new Error(`${key} is required for a signed release (see apps/android/README.md)`)
  }
}

const runtime = path.join(root, 'mobile-runtime')
const apiPackage = path.join(runtime, 'node_modules/@neteasecloudmusicapienhanced/api/package.json')
if (!fs.existsSync(apiPackage)) throw new Error('Run npm run android:install from the repository root first')

// nodejs-mobile 18 不能直接 require ESM。预览和 APK 共用同一份云盘逻辑及标签解析器，
// 保留 API 包的实际文件路径，供它按目录加载路由和上传插件。
function buildRuntime(dest) {
  const outfile = path.join(dest, 'index.js')
  require('esbuild').buildSync({
    entryPoints: [path.join(runtime, 'index.js')],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node18',
    alias: { 'music-metadata': require.resolve('music-metadata') },
    // debug 的可选依赖由 mobile-runtime 提供，避免带入桌面开发环境的不同版本。
    external: ['bridge', '@neteasecloudmusicapienhanced/api', 'supports-color'],
  })
  return outfile
}

if (mode === 'api') {
  run(process.execPath, [buildRuntime(path.join(runtime, 'dist'))])
  process.exit(0)
}

// Capacitor sync regenerates native plugin wiring and replaces assets/public entirely.
run(process.execPath, [path.join(root, 'node_modules/vite/bin/vite.js'), 'build'])
run(process.execPath, [path.join(root, 'node_modules/@capacitor/cli/bin/capacitor'), 'sync', 'android'])

const publicDir = path.join(root, 'android/app/src/main/assets/public')
const runtimeDest = path.join(publicDir, 'nodejs')
buildRuntime(runtimeDest)
for (const name of ['package.json', 'node_modules']) {
  fs.cpSync(path.join(runtime, name), path.join(runtimeDest, name), { recursive: true, dereference: true })
}
run(process.execPath, [path.join(root, '../../scripts/patch-ncm-api.cjs'), path.join(runtimeDest, 'node_modules')])
run(process.execPath, [path.join(__dirname, 'patch-path-to-regexp.cjs'), path.join(runtimeDest, 'node_modules')])
const index = path.join(publicDir, 'index.html')
fs.writeFileSync(index, fs.readFileSync(index, 'utf8').replace('<head>', '<head><script>window.__HM_APP__ = true;</script>'))
if (mode === 'sync') process.exit(0)

const androidDir = path.join(root, 'android')
const windows = process.platform === 'win32'
run(windows ? 'gradlew.bat' : './gradlew', [tasks[mode], '--console=plain', ...process.argv.slice(3)], androidDir, windows)

const artifact = path.join(androidDir, `app/build/outputs/apk/${mode}/app-${mode}.apk`)
const output = path.join(root, 'release', version, `Hydrogen.Music-Android-${version}-${mode}.apk`)
fs.mkdirSync(path.dirname(output), { recursive: true })
fs.copyFileSync(artifact, output)
console.log(`Android artifact: ${output}`)
