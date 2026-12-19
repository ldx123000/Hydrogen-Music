import pinia from '../store/pinia'
import { useUserStore } from "../store/userStore"
import { isLogin } from "./authority"

const userStore = useUserStore(pinia)
function checkSongPlayable(song, loggedIn, privilege = song?.privilege) {

  const status = {
    playable: true,
    reason: ''
  }
  if (privilege?.pl > 0)
    return status

  if (song.fee === 1 || privilege?.fee === 1) {
    status.vipOnly = true

    const vipType = userStore.user?.vipType
    if (!loggedIn() || Number(vipType) === 0) {
      status.playable = false
      status.reason = '仅限 VIP 会员'
    }
  } else if (song.fee === 4 || privilege?.fee === 4) {
    status.playable = false
    status.reason = '付费专辑'
  } else if (song.noCopyrightRcmd !== null && song.noCopyrightRcmd !== undefined) {
    status.playable = false
    status.reason = '无版权'
  } else if (privilege?.st < 0 && loggedIn()) {
    status.playable = false
    status.reason = '已下架'
  }
  return status
}

// 只有调用 getPlaylistAll接口时，才需传入privileges数组
export function mapSongsPlayableStatus(songs, privilegeList = []) {
  if (songs?.length === undefined) return

  // 同一批歌曲在一次同步调用中完成判断，避免每首歌都读取登录存储。
  let loginState
  const loggedIn = () => loginState ??= isLogin()
  return songs.map((song, i) => Object.assign(song, checkSongPlayable(song, loggedIn, privilegeList[i])))
}
