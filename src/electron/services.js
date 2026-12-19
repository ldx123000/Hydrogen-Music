const http = require('http')
const path = require('path')
const { setTimeout: delay } = require('node:timers/promises')

const API_PORT = 36530
const API_READY_TIMEOUT_MS = 12000
const API_READY_POLL_INTERVAL_MS = 150

function loadEnhancedApi() {
    let enhancedApi = null
    let generateNcmApiConfig = null
    try {
        process.env.DOTENV_CONFIG_QUIET = process.env.DOTENV_CONFIG_QUIET || 'true'
        enhancedApi = require('@neteasecloudmusicapienhanced/api')
    } catch (error) {
        console.log('增强版API加载失败:', error.message)
    }

    if (enhancedApi) {
        try {
            generateNcmApiConfig = require('@neteasecloudmusicapienhanced/api/generateConfig')
        } catch (error) {
            console.log('API配置初始化模块加载失败:', error.message)
        }
    }
    return { enhancedApi, generateNcmApiConfig }
}

function waitForServerListening(server, timeoutMs = 4000) {
    if (!server || server.listening) return Promise.resolve()

    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            cleanup()
            reject(new Error('ncm-api-listen-timeout'))
        }, timeoutMs)

        const cleanup = () => {
            clearTimeout(timer)
            server.off('listening', onListening)
            server.off('error', onError)
        }

        const onListening = () => {
            cleanup()
            resolve()
        }

        const onError = (error) => {
            cleanup()
            reject(error)
        }

        server.once('listening', onListening)
        server.once('error', onError)
    })
}

function probeServer(url, timeoutMs = 1000) {
    return new Promise((resolve, reject) => {
        const req = http.get(url, (res) => {
            res.resume()
            resolve(res.statusCode || 200)
        })

        req.setTimeout(timeoutMs, () => {
            req.destroy(new Error('ncm-api-probe-timeout'))
        })

        req.on('error', reject)
    })
}

async function waitForApiReachable(url, timeoutMs = API_READY_TIMEOUT_MS, intervalMs = API_READY_POLL_INTERVAL_MS) {
    const deadline = Date.now() + timeoutMs
    let lastError = null

    while (Date.now() < deadline) {
        try {
            await probeServer(url)
            return
        } catch (error) {
            lastError = error
            await delay(intervalMs)
        }
    }

    throw lastError || new Error('ncm-api-unreachable')
}

async function getNcmApiModuleDefs(enhancedApi) {
    if (!enhancedApi || typeof enhancedApi.getModulesDefinitions !== 'function') return undefined

    const moduleRoot = path.join(path.dirname(require.resolve('@neteasecloudmusicapienhanced/api')), 'module')
    const moduleDefs = await enhancedApi.getModulesDefinitions(moduleRoot, {
        'daily_signin.js': '/daily_signin',
        'fm_trash.js': '/fm_trash',
        'personal_fm.js': '/personal_fm',
    })
    const cloudModule = require('./ncmCloudUpload')

    return moduleDefs.map(moduleDef => {
        if (moduleDef && moduleDef.identifier === 'cloud') {
            return {
                ...moduleDef,
                route: '/cloud',
                module: cloudModule,
            }
        }
        return moduleDef
    })
}

module.exports = async function startNeteaseMusicApi() {
    const { enhancedApi, generateNcmApiConfig } = loadEnhancedApi()
    if (enhancedApi && enhancedApi.serveNcmApi) {
        try {
            if (typeof generateNcmApiConfig === 'function') {
                await generateNcmApiConfig()
            }
            const moduleDefs = await getNcmApiModuleDefs(enhancedApi)
            const appExt = await enhancedApi.serveNcmApi({
                checkVersion: false,
                port: API_PORT,
                moduleDefs,
            })
            await waitForServerListening(appExt && appExt.server)
            await waitForApiReachable(`http://127.0.0.1:${API_PORT}/`)
            return { ready: true }
        } catch (error) {
            const errorMessage = error && error.message ? error.message : 'unknown error'
            console.log('API服务器启动失败:', errorMessage)
            return { ready: false, error: errorMessage }
        }
    }
    const errorMessage = 'NCM API module unavailable'
    console.log('NCM API 模块不可用，后续请求可能失败')
    return { ready: false, error: errorMessage }
}
