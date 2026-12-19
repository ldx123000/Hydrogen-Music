import pinia from '../store/pinia'
import { refreshLogin } from '../api/login'
import { getLikelist, getUserPlaylist, getUserProfile, logout } from '../api/user'
import { useUserStore } from '../store/userStore'
import { useCloudStore } from '../store/cloudStore'
import { getCookie, isLogin, setCookies, updateStoredAuthCookies } from './authority'
import { clearAccountScopedState } from './accountState'
import { resolveFavoritePlaylistMeta } from './favoritePlaylist'
import { runIdleTask } from './player/idleTask'
import { dialogOpen, noticeOpen } from './dialog'

const userStore = useUserStore(pinia)

let accountSessionToken = 0
const cloudDiskDataPreloadMaxAge = 5 * 60 * 1000
const logoutDialogTitle = '确定退出'
const logoutDialogText = '退出后需要重新登录才能使用账号相关功能，确定退出吗？'

function nextAccountSessionToken() {
    accountSessionToken += 1
    return accountSessionToken
}

function isAccountSessionTokenActive(token) {
    return token === accountSessionToken
}

function isOnlineSessionActive(token) {
    return isAccountSessionTokenActive(token) && !userStore.localOnlyMode
}

// 区分「登录失效」与「临时故障」：只有前者才允许清空登录态。
// 冷启动时内嵌 Node 刚就绪，getUserProfile 可能因超时/网络抖动失败，
// 若一律走 clearCurrentAccountSessionState 会把存储的 MUSIC_U 误杀，
// 表现为「明明登录过，过几天打开就掉登录」。
function isAuthError(error) {
    const data = error?.response?.data
    const code = data?.code ?? error?.response?.status
    const text = String(data?.msg || data?.message || error?.message || '')
    return code === 301 || code === 401 || code === 403
        || /需要登录|请先登录|not\s*login|invalid\s*session/i.test(text)
}

function scheduleCloudDiskDataPreload(profile, token) {
    const userId = profile?.userId
    if (!userId || !userStore.cloudDiskPage) return

    const normalizedUserId = String(userId)
    void runIdleTask(async () => {
        if (!isOnlineSessionActive(token) || !isLogin() || String(userStore.user?.userId || '') !== normalizedUserId || !userStore.cloudDiskPage) return

        const cloudStore = useCloudStore(pinia)
        await cloudStore.refreshCloudData(normalizedUserId, { maxAge: cloudDiskDataPreloadMaxAge })
    }, { timeout: 1800, fallbackDelay: 900 }).catch(() => {})
}

async function ensureCsrfCookie(token) {
    if (getCookie('__csrf')) return

    try {
        const refreshResult = await refreshLogin()
        if (isAccountSessionTokenActive(token)) updateStoredAuthCookies(refreshResult)
    } catch (error) {
        console.warn('刷新网易云登录 Cookie 失败:', error)
    }
}

async function hydrateAccountSession(token) {
    const profileResult = await getUserProfile()
    if (!isOnlineSessionActive(token)) return null
    if (profileResult?.code != null && profileResult.code != 200) {
        throw new Error(profileResult.message || profileResult.msg || '加载账号信息失败')
    }

    const profile = profileResult?.profile || null
    userStore.updateUser(profile)

    if (!profile?.userId) {
        userStore.updateLikelist([])
        userStore.updateFavoritePlaylistMeta(null)
        return profile
    }

    // 仅刷新仍属于当前会话、且请求期间没有被用户编辑过的数据。
    const account = userStore.user
    const likes = userStore.likelist
    const favoriteId = userStore.favoritePlaylistId
    const isCurrent = () => isOnlineSessionActive(token) && userStore.user === account
    await Promise.all([
        getLikelist(profile.userId).then(result => {
            if (!isCurrent() || userStore.likelist !== likes) return
            if (!Array.isArray(result?.ids) || (result.code != null && result.code != 200)) {
                throw new Error('未获取到喜欢列表')
            }
            userStore.updateLikelist(result.ids)
        }).catch(error => {
            if (!isCurrent()) return
            if (!userStore.likelist) userStore.updateLikelist([])
            console.error('加载喜欢列表失败:', error)
        }),
        getUserPlaylist({ uid: profile.userId, limit: 5, offset: 0, timestamp: Date.now() }).then(result => {
            if (!isCurrent() || userStore.favoritePlaylistId !== favoriteId) return
            if (!Array.isArray(result?.playlist) || (result.code != null && result.code != 200)) {
                throw new Error('未获取到喜欢歌单信息')
            }
            userStore.updateFavoritePlaylistMeta(resolveFavoritePlaylistMeta(result.playlist, profile.userId))
        }).catch(error => {
            if (isCurrent()) console.error('加载喜欢歌单信息失败:', error)
        }),
    ])
    if (!isCurrent()) return null
    scheduleCloudDiskDataPreload(profile, token)
    return profile
}

async function clearCurrentAccountSessionState(token) {
    if (!isAccountSessionTokenActive(token)) return
    await clearAccountScopedState({ clearSessionCookies: true })
}

export async function initializeCurrentAccountSession() {
    const token = nextAccountSessionToken()

    if (!isLogin()) {
        await clearCurrentAccountSessionState(token)
        return null
    }

    await clearAccountScopedState({ clearCookies: false, clearSessionCookies: true, clearStores: false })
    if (!isOnlineSessionActive(token)) return null
    await ensureCsrfCookie(token)
    if (!isOnlineSessionActive(token)) return null

    try {
        return await hydrateAccountSession(token)
    } catch (error) {
        if (!isOnlineSessionActive(token)) return null
        if (isAuthError(error)) {
            await clearCurrentAccountSessionState(token)
        }
        throw error
    }
}

export async function applyLoginSession(data) {
    const token = nextAccountSessionToken()

    await clearCurrentAccountSessionState(token)
    if (!isAccountSessionTokenActive(token)) return null

    setCookies(data)
    await ensureCsrfCookie(token)
    if (!isAccountSessionTokenActive(token)) return null

    try {
        if (!isLogin()) {
            await clearCurrentAccountSessionState(token)
            throw new Error('登录失败，未获取到登录凭证')
        }
        const profile = await hydrateAccountSession(token)
        if (!isAccountSessionTokenActive(token)) return null
        if (!profile?.userId) {
            await clearCurrentAccountSessionState(token)
            throw new Error('登录失败，未获取到账号信息，请重试')
        }
        return profile
    } catch (error) {
        if (isAuthError(error)) {
            await clearCurrentAccountSessionState(token)
        }
        throw error
    }
}

export async function logoutCurrentAccountSession() {
    const token = nextAccountSessionToken()

    if (isLogin()) {
        try {
            await logout()
        } catch (_) {
            // Prefer local cleanup over leaving stale session state behind.
        }
    }

    await clearCurrentAccountSessionState(token)
}

export async function logoutAccount(router) {
    if (!isLogin()) {
        noticeOpen('您已退出账号', 2)
        return
    }

    await logoutCurrentAccountSession()
    router.push('/')
    noticeOpen('已退出账号', 2)
}

export function confirmAccountLogout(router) {
    if (!isLogin()) {
        noticeOpen('您已退出账号', 2)
        return
    }

    dialogOpen(logoutDialogTitle, logoutDialogText, flag => {
        if (flag) void logoutAccount(router)
    })
}
