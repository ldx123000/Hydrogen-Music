<script setup>
import { ref, watch, computed, onUnmounted } from 'vue';
import QRCode from 'qrcode';
import { songTime2 } from '../utils/time';
import { loadMusicVideo, unloadMusicVideo, pauseCurrentMusicVideo, reopenCurrentMusicVideo } from '../utils/player/lazy';
import VueSlider from 'vue-slider-component';
import { dialogOpen, noticeOpen } from '../utils/dialog';
import { clearStoredBiliSession, hasStoredBiliSession, migrateLegacyBiliSession, readStoredBiliCookie, storeBiliCookies } from '../utils/biliSession';
import { resolveBiliLoginCookies } from '../utils/biliLoginCookies.mjs';
import { invalidateStoredMusicVideoVerifyCache, verifyStoredMusicVideo } from '../utils/musicVideoLookup';
import { buildMusicVideoTimingSegment, clampVideoTimingRange, hasTimingOverlap } from '../utils/musicVideoTiming';
import { useUserStore } from '../store/userStore';
import { usePlayerStore } from '../store/playerStore';
import { storeToRefs } from 'pinia';

const userStore = useUserStore();
const playerStore = usePlayerStore();
const { addMusicVideo, songId, currentMusicVideo } = storeToRefs(playerStore);
const toLogin = ref(false);
const qrKey = ref(null);
const qrcodeImg = ref(null);
const checkQRTimer = ref(null);
const videoUrl = ref(null);
const currentVideoInfo = ref(null);
const selectedInfo = ref({});
const musicTiming = ref(0);
const videoTiming = ref([0, 0]);
const timingList = ref(null);
const progress = ref(0);
const isDownloading = ref(false);
const currentSongHasVideo = ref(false); // 当前歌曲是否确实有视频文件
let currentSongVideoCheckToken = 0;
const BILI_PLAYURL_API = 'https://api.bilibili.com/x/player/playurl';
const TIME_INPUT_PATTERN = /^(\d+:)?\d{1,2}(\.\d{0,1})?$/;
migrateLegacyBiliSession();
if (!hasStoredBiliSession() && userStore.biliUser) {
    userStore.clearBiliAccountState();
}
const headers = {
    Accept: '*/*',
    'Accept-Encoding': 'gzip, deflate',
    'Accept-Language': 'zh-CN,zh;q=0.8',
    'Content-Type': 'application/json;charset=UTF-8',
    referer: 'https://www.bilibili.com/',
    'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
};

const applyBiliCookieToHeaders = () => {
    headers.cookie = readStoredBiliCookie() || '';
};

const requestTrustedResource = (url, option = {}) => {
    if (!windowApi || typeof windowApi.requestTrustedResource !== 'function') {
        return Promise.reject(new Error('windowApi.requestTrustedResource 不可用'));
    }
    return windowApi.requestTrustedResource({ url, option });
};

const clearCurrentVideoStreams = () => {
    if (!currentVideoInfo.value) return;
    currentVideoInfo.value.quality = null;
    currentVideoInfo.value.video = null;
};

const getPlayUrlQualityOptions = data => {
    const formats = Array.isArray(data.support_formats) ? data.support_formats : [];
    if (data.accept_description?.length) {
        return data.accept_description.map((label, index) => ({
            label,
            id: data.accept_quality?.[index] ?? formats[index]?.quality,
        }));
    }
    return formats.map(f => ({
        label: f.display_desc || f.new_description || f.description,
        id: f.quality,
    })).filter(option => option.label);
};

const getPlayUrlVideoStreams = data => {
    if (data.dash?.video) return data.dash.video;
    if (data.durl) return data.durl.map(d => ({ url: d.url, id: data.quality }));
    return null;
};

const fetchBiliPlayUrlData = async cid => {
    const selection = selectedInfo.value;
    const videoData = await requestTrustedResource(BILI_PLAYURL_API, {
        headers,
        params: { bvid: selectedInfo.value.bvid, cid, fourk: 1, fnval: 80 },
    });
    if (selection !== selectedInfo.value) return null;
    if (videoData?.code === 0 && videoData.data) return videoData.data;

    clearCurrentVideoStreams();
    noticeOpen('获取画质失败，请尝试重新登录或重试', 2);
    return null;
};

const applyBiliPlayUrlData = (data, { includeVideo = true, updateDuration = false } = {}) => {
    if (!data || !currentVideoInfo.value) return;
    const options = getPlayUrlQualityOptions(data);
    currentVideoInfo.value.quality = options.map(option => option.label);
    currentVideoInfo.value.qualityIds = options.map(option => option.id);
    if (includeVideo) currentVideoInfo.value.video = getPlayUrlVideoStreams(data);
    if (updateDuration) {
        currentVideoInfo.value.duration = (data.dash && data.dash.duration) || currentVideoInfo.value.duration;
    }
};

let qrSessionToken = 0;
let qrPollingInFlight = false;
let qrPollFailureCount = 0;
const MAX_QR_POLL_FAILURES = 3;

const loginOrLogout = () => {
    if (!userStore.biliUser) {
        toLogin.value = true;
        if (qrKey.value) {
            checkQRCode().then(result => {
                if (!toLogin.value) return;
                if (result && (result.code === 86101 || result.code === 86090)) checkInterval();
                else getQRCode();
            });
        } else {
            getQRCode();
        }
    } else {
        clearStoredBiliSession();
        headers.cookie = '';
        userStore.clearBiliAccountState();
        qrKey.value = null;
    }
};
const clearQRCodeTimer = () => {
    qrSessionToken += 1;
    qrPollingInFlight = false;
    qrPollFailureCount = 0;
    if (!checkQRTimer.value) return;
    clearInterval(checkQRTimer.value);
    checkQRTimer.value = null;
};
const getQRCode = () => {
    clearQRCodeTimer();
    const token = qrSessionToken;
    requestTrustedResource('https://passport.bilibili.com/x/passport-login/web/qrcode/generate', { headers })
        .then(result => {
            if (token !== qrSessionToken || !toLogin.value) return;
            if (result?.code === 0 && result.data?.qrcode_key) {
                qrKey.value = result.data.qrcode_key;
                let opts = {
                    errorCorrectionLevel: 'Q',
                    type: 'image/png',
                    width: 192,
                    height: 192,
                    color: {
                        dark: '#000000',
                        light: '#FFFFFF',
                    },
                };
                QRCode.toDataURL(result.data.url, opts, (err, url) => {
                    if (token !== qrSessionToken) return;
                    if (err) {
                        console.error('渲染二维码失败:', err);
                        return;
                    }
                    qrcodeImg.value = url;
                });
                checkInterval(token);
            } else {
                console.error('生成二维码失败:', result);
                noticeOpen('获取二维码失败，请稍后重试', 2);
            }
        })
        .catch(error => {
            if (token !== qrSessionToken) return;
            console.error('请求二维码失败:', error);
            noticeOpen('获取二维码失败，请检查网络', 2);
        });
};
const checkQRCode = async () => {
    if (!qrKey.value) return null;
    try {
        const result = await requestTrustedResource('https://passport.bilibili.com/x/passport-login/web/qrcode/poll', {
            method: 'GET',
            headers,
            params: {
                qrcode_key: qrKey.value,
            },
        });
        if (result?.code === 0) {
            return result.data;
        }
        return null;
    } catch (error) {
        console.error('检查二维码状态失败:', error);
        return null;
    }
};
const checkInterval = (token = qrSessionToken) => {
    if (checkQRTimer.value) {
        clearInterval(checkQRTimer.value);
        checkQRTimer.value = null;
    }
    checkQRTimer.value = setInterval(() => {
        if (token !== qrSessionToken || !toLogin.value || qrPollingInFlight) return;
        qrPollingInFlight = true;
        checkQRCode()
            .then(result => {
                if (token !== qrSessionToken || !toLogin.value) return;
                if (!result) {
                    qrPollFailureCount += 1;
                    if (qrPollFailureCount >= MAX_QR_POLL_FAILURES) {
                        clearQRCodeTimer();
                        noticeOpen('二维码状态检查失败，请重新打开登录', 2);
                    }
                    return;
                }

                qrPollFailureCount = 0;
                if (result.code === 86101 || result.code === 86090) {
                    return;
                } else if (result.code === 86038) {
                    getQRCode();
                    return;
                } else if (result.code === 0) {
                    loginHandle(result);
                } else {
                    console.warn('未知状态码:', result.code);
                    getQRCode();
                }
            })
            .finally(() => {
                qrPollingInFlight = false;
            });
    }, 3000);
};
const loginHandle = async data => {
    closeLogin();
    try {
        const loginCookies = resolveBiliLoginCookies(data);
        if (!loginCookies) {
            noticeOpen(data?.url ? '登录失败：无法获取SESSDATA' : '登录失败：未获取到登录信息', 2);
            loginOrLogout();
            return;
        }

        const cookieStr = storeBiliCookies(loginCookies);
        headers.cookie = cookieStr;

        // 使用正确的用户信息API
        const userInfo = await requestTrustedResource('https://api.bilibili.com/x/web-interface/nav', { headers });

        if (userInfo.code == 0) {
            noticeOpen('登录成功', 2);
            userStore.biliUser = userInfo.data;
            if (selectedInfo.value.bvid) {
                try {
                    await search();
                } catch (_) {
                    // ignore
                }
            }
        } else {
            noticeOpen('获取用户信息失败', 2);
            loginOrLogout();
        }
    } catch (error) {
        console.error('登录处理失败:', error);
        noticeOpen('登录失败', 2);
        loginOrLogout();
    }
};
const closeLogin = () => {
    toLogin.value = false;
    clearQRCodeTimer();
};
const search = async () => {
    if (videoUrl.value == '' || !videoUrl.value) {
        noticeOpen('请输入视频链接或BV号！', 2);
        return;
    } else {
        let bv = checkUrl();
        if (bv) {
            setDefault();
            currentVideoInfo.value = null;
            selectedInfo.value = { bvid: bv };
            const selection = selectedInfo.value;
            applyBiliCookieToHeaders();
            const videoInfo = await requestTrustedResource('https://api.bilibili.com/x/web-interface/view', { headers, params: { bvid: bv } });
            if (selection !== selectedInfo.value) return;
            if (videoInfo.code == 0) {
                currentVideoInfo.value = videoInfo.data;
                const playUrlData = await fetchBiliPlayUrlData(currentVideoInfo.value.cid);
                if (!playUrlData || selection !== selectedInfo.value) return;
                applyBiliPlayUrlData(playUrlData, {
                    includeVideo: currentVideoInfo.value.pages.length == 1,
                });
                if (currentVideoInfo.value.pages.length == 1) {
                    selectedInfo.value.part = currentVideoInfo.value.cid;
                }
                return selection;
            } else noticeOpen('获取视频失败', 3);
        } else {
            noticeOpen('请输入正确的链接或BV号！', 2);
        }
    }
};
const checkUrl = () => {
    const raw = String(videoUrl.value || '').trim();
    const match = raw.match(/BV[0-9A-Za-z]+/);
    return match ? match[0] : false;
};
const setDefault = () => {
    musicTiming.value = 0;
    videoTiming.value = [0, 0];
    timingList.value = null;
};
const selectPart = async cid => {
    setDefault();
    selectedInfo.value = { ...selectedInfo.value, part: cid };
    const selection = selectedInfo.value;
    clearCurrentVideoStreams();
    applyBiliCookieToHeaders();
    const playUrlData = await fetchBiliPlayUrlData(cid);
    if (!playUrlData || selection !== selectedInfo.value) return;
    applyBiliPlayUrlData(playUrlData, { updateDuration: true });
    return selection;
};
const selectQuality = (item, index) => {
    if (!hasStoredBiliSession()) {
        if (item != '流畅 360P' && item != '清晰 480P') {
            noticeOpen('该清晰度需要登录账号', 2);
            return;
        }
    } else if (!userStore.biliUser?.vipStatus) {
        if (item != '流畅 360P' && item != '清晰 480P' && item != '高清 720P' && item != '高清 1080P') {
            noticeOpen('该清晰度需要大会员', 2);
            return;
        }
    }
    selectedInfo.value.quality = item;
    selectedInfo.value.qn = index;
};
const normalizeVideoTimingRange = range => {
    if (!Array.isArray(range)) return [0, 0];
    const start = Math.max(0, Number(range[0]) || 0);
    const end = Math.max(start, Number(range[1]) || 0);
    return [start, end];
};
watch(
    () => [musicTiming.value, videoTiming.value],
    () => {
        const normalizedRange = normalizeVideoTimingRange(videoTiming.value);
        if (normalizedRange[0] !== videoTiming.value[0] || normalizedRange[1] !== videoTiming.value[1]) {
            videoTiming.value = normalizedRange;
            return;
        }
        if (!addMusicVideo.value) return;
        const vInterval = videoTiming.value[1] - videoTiming.value[0];
        const mInterval = Math.max(0, addMusicVideo.value.dt - musicTiming.value);
        if (vInterval > mInterval) videoTiming.value = clampVideoTimingRange(videoTiming.value, mInterval);
    }
);
const addTiming = () => {
    if (videoTiming.value[1] - videoTiming.value[0] <= 3) {
        noticeOpen('视频播放段需大于3秒', 2);
        return;
    }
    const nextTiming = buildMusicVideoTimingSegment(musicTiming.value, videoTiming.value);

    if (timingList.value == null) {
        timingList.value = [nextTiming];
    } else {
        if (hasTimingOverlap(timingList.value, nextTiming)) {
            noticeOpen('该时间段已存在视频', 2);
            return;
        }
        timingList.value.push(nextTiming);
    }
    noticeOpen('添加时间段成功', 1);
    sortList();
};
const sortList = () => {
    timingList.value.sort((a, b) => a.start - b.start);
};
const deleteTiming = index => {
    timingList.value.splice(index, 1);
    if (timingList.value.length == 0) timingList.value = null;
};
const addConfirm = () => {
    if (isDownloading.value) {
        cancelDownload();
        return;
    }
    if (addMusicVideo.value.isSave) dialogOpen('确认添加', '本歌曲在本地已保存有视频记录，继续添加将覆盖旧数据，您确定吗？', addVideo);
    else addVideo(true);
};
const addVideo = async flag => {
    if (!flag) return;
    const { video, quality, qualityIds } = currentVideoInfo.value || {};
    const { qn, quality: label } = selectedInfo.value;
    const index = label && quality?.[qn] === label ? qn : quality?.indexOf(label);
    const streams = video || [];
    // 同一画质可能有多种编码，优先按接口给出的画质 ID 匹配。
    let targetId = qualityIds?.[index];
    if (targetId == null && index >= 0) {
        const ids = [...new Set(streams.map(stream => stream.id))];
        if (ids.length === quality.length) targetId = ids[index];
    }
    const candidates = targetId == null ? [] : streams.filter(stream => String(stream.id) === String(targetId));
    const chosen = candidates.find(stream => stream.codecs?.toLowerCase().includes('avc1')) || candidates[0];
    if (!chosen) {
        noticeOpen('未获取到可下载的视频源', 2);
        return;
    }

    const finalUrl = chosen.baseUrl || chosen.base_url || chosen.url
    const finalCodec = (chosen.codecs || '').toLowerCase()

    const targetSongId = addMusicVideo.value?.id;
    if (!targetSongId) return;
    isDownloading.value = true;
    noticeOpen('开始添加，请稍后', 2);
    applyBiliCookieToHeaders();

    windowApi
        .getBiliVideo({
            url: finalUrl,
            option: {
                headers,
                params: {
                    id: targetSongId,
                    bv: selectedInfo.value.bvid,
                    cid: selectedInfo.value.part,
                    quality: selectedInfo.value.quality,
                    qn: index,
                    codec: finalCodec,
                    timing: JSON.stringify(timingList.value),
                },
            },
        })
        .then(async result => {
            isDownloading.value = false;
            if (result == 'noSavePath') {
                noticeOpen('请先在设置中设置音乐视频缓存目录', 2);
                return;
            } else if (result == 'failed') {
                noticeOpen('添加失败', 2);
                return;
            } else if (result == 'cancel') {
                noticeOpen('已取消缓存', 3);
                return;
            } else if (result == 'success') {
                noticeOpen('添加成功', 2);
                invalidateStoredMusicVideoVerifyCache(targetSongId);
                if (songId.value == targetSongId) {
                    await loadMusicVideo(targetSongId);
                    checkCurrentSongVideo();
                }
                if (addMusicVideo.value?.id === targetSongId) addMusicVideo.value = null;
            }
            progress.value = 0;
        })
        .catch(() => {
            isDownloading.value = false;
            progress.value = 0;
            noticeOpen('添加失败', 2);
        });
};
const cancelDownload = () => {
    windowApi.cancelDownloadMusicVideo();
    isDownloading.value = false;
    progress.value = 0;
};
const editTiming = (m1, v1, v2) => {
    musicTiming.value = m1;
    videoTiming.value = [v1, v2];
};
const deleteConfirm = () => {
    if (addMusicVideo.value.isSave) {
        dialogOpen('确认删除', '本歌曲在本地已保存有视频记录，确定删除吗？若需要删除本地文件请前往设置。', deleteVideo);
    } else {
        // 清理当前编辑状态
        setDefault();
        currentVideoInfo.value = null;
        selectedInfo.value = {};
        videoUrl.value = null;

        // 如果当前正在编辑的是正在播放歌曲的视频，也要立即更新状态
        if (songId.value == addMusicVideo.value.id) {
            // 重新检查当前歌曲的视频状态
            checkCurrentSongVideo();
        }
    }
};
const deleteVideo = flag => {
    const targetSongId = addMusicVideo.value?.id;
    if (flag && targetSongId) {
        windowApi.deleteMusicVideo(targetSongId).then(async result => {
            if (result) {
                invalidateStoredMusicVideoVerifyCache(targetSongId);
                noticeOpen('删除成功', 2);
                setDefault();
                currentVideoInfo.value = null;
                selectedInfo.value = {};
                videoUrl.value = null;
                if (addMusicVideo.value?.id === targetSongId) addMusicVideo.value.isSave = false;

                // 如果删除的视频正好是当前播放歌曲的视频，立即清理
                if (songId.value == targetSongId) {
                    await unloadMusicVideo();
                    checkCurrentSongVideo();
                }
            } else noticeOpen('删除失败', 2);
        }).catch(() => {
            noticeOpen('删除失败', 2);
        });
    }
};
const loadData = () => {
    const initialSelection = selectedInfo.value;
    const targetSongId = addMusicVideo.value?.id;
    if (targetSongId != null) {
        windowApi.musicVideoIsExists({ id: targetSongId, method: 'get' }).then(async result => {
            if (!result || selectedInfo.value !== initialSelection || addMusicVideo.value?.id !== targetSongId) return;
            addMusicVideo.value.isSave = true;
            videoUrl.value = result.data.bv;
            const selection = await search();
            if (selection !== selectedInfo.value || addMusicVideo.value?.id !== targetSongId) return;
            if (result.data.cid && result.data.cid !== selection.part) {
                const part = await selectPart(result.data.cid);
                if (part !== selectedInfo.value || addMusicVideo.value?.id !== targetSongId) return;
            }
            timingList.value = result.data.timing;
            selectedInfo.value = {
                ...selectedInfo.value,
                bvid: result.data.bv,
                quality: result.data.quality,
                qn: result.data.qn,
            };
        }).catch(() => {});
    }
};
const removeDownloadVideoProgressListener = windowApi.downloadVideoProgress((event, value) => {
    progress.value = value;
});
loadData();

onUnmounted(() => {
    clearQRCodeTimer();
    removeDownloadVideoProgressListener?.();
});

const formatTime = time => {
    const safeTime = Math.max(0, Number(time) || 0);
    let min = Math.floor(safeTime / 60);
    let sec = Math.floor(safeTime % 60);
    let decimal = Math.round((safeTime - Math.floor(safeTime)) * 10);
    if (decimal === 10) {
        sec++;
        decimal = 0;
    }
    if (sec >= 60) {
        sec -= 60;
        min++;
    }
    const minText = String(min).padStart(2, '0');
    const secText = String(sec).padStart(2, '0');
    return decimal > 0 ? `${minText}:${secText}.${decimal}` : `${minText}:${secText}`;
};
const parseTimeInput = value => {
    const rawValue = String(value ?? '').trim();
    if (!rawValue || !TIME_INPUT_PATTERN.test(rawValue)) return null;

    const parts = rawValue.split(':');
    const secText = parts.pop();
    const minText = parts.length ? parts[0] : '0';
    const min = Number.parseInt(minText, 10);
    const sec = Number.parseFloat(secText);

    if (!Number.isFinite(min) || !Number.isFinite(sec) || min < 0 || sec < 0 || sec >= 60) return null;
    return min * 60 + sec;
};
const clampTimeValue = (value, max) => {
    const parsed = Number(value);
    const upper = Math.max(0, Number(max) || 0);
    if (!Number.isFinite(parsed)) return 0;
    return Math.min(Math.max(0, parsed), upper);
};
const musicTimingMax = computed(() => Math.max(0, Number(addMusicVideo.value?.dt) || 0));
const videoTimingMax = computed(() => Math.max(0, Number(currentVideoInfo.value?.duration) || 0));
const safeMusicTiming = computed({
    get: () => clampTimeValue(musicTiming.value, musicTimingMax.value),
    set: value => {
        musicTiming.value = clampTimeValue(value, musicTimingMax.value);
    },
});
const safeVideoTiming = computed({
    get: () => {
        const max = videoTimingMax.value;
        const start = clampTimeValue(videoTiming.value?.[0], max);
        const end = clampTimeValue(videoTiming.value?.[1], max);
        return start <= end ? [start, end] : [end, start];
    },
    set: value => {
        if (!Array.isArray(value)) {
            videoTiming.value = [0, 0];
            return;
        }

        const max = videoTimingMax.value;
        const start = clampTimeValue(value[0], max);
        const end = clampTimeValue(value[1], max);
        videoTiming.value = start <= end ? [start, end] : [end, start];
    },
});
const safeVideoTimingMaxRange = computed(() => Math.max(0, musicTimingMax.value - safeMusicTiming.value));
const commitMusicTimingInput = event => {
    const value = parseTimeInput(event.target.value);
    if (value === null) {
        event.target.value = formatTime(musicTiming.value);
        return;
    }
    musicTiming.value = clampTimeValue(value, addMusicVideo.value?.dt);
    event.target.value = formatTime(musicTiming.value);
};
const commitVideoTimingInput = (event, index) => {
    const value = parseTimeInput(event.target.value);
    if (value === null) {
        event.target.value = formatTime(videoTiming.value[index]);
        return;
    }

    const nextTiming = [...videoTiming.value];
    nextTiming[index] = clampTimeValue(value, currentVideoInfo.value?.duration);
    if (index === 0 && nextTiming[0] > nextTiming[1]) nextTiming[1] = nextTiming[0];
    if (index === 1 && nextTiming[1] < nextTiming[0]) nextTiming[0] = nextTiming[1];
    videoTiming.value = nextTiming;
    event.target.value = formatTime(videoTiming.value[index]);
};
const selectTimeInput = event => {
    event.target.select();
};
const close = () => {
    if (isDownloading.value) cancelDownload();
    addMusicVideo.value = null;
};

// 检查当前歌曲是否有对应的视频数据
const hasCurrentVideo = () => {
    return currentMusicVideo.value && currentMusicVideo.value.id && currentMusicVideo.value.id === songId.value && addMusicVideo.value && addMusicVideo.value.id === songId.value;
};

// 检查当前歌曲是否确实有对应的视频文件
const checkCurrentSongVideo = async () => {
    const targetSongId = songId.value;
    currentSongVideoCheckToken += 1;
    const requestToken = currentSongVideoCheckToken;

    if (!targetSongId) {
        currentSongHasVideo.value = false;
        return;
    }

    try {
        const result = await verifyStoredMusicVideo(targetSongId);
        if (requestToken !== currentSongVideoCheckToken || songId.value !== targetSongId) return;
        currentSongHasVideo.value = !!(result && result !== '404' && result.data?.path);
    } catch (error) {
        if (requestToken !== currentSongVideoCheckToken || songId.value !== targetSongId) return;
        console.error('检查当前歌曲视频文件时出错:', error);
        currentSongHasVideo.value = false;
    }
};

// 监听songId变化，自动检查视频文件
watch(
    songId,
    () => {
        checkCurrentSongVideo();
    },
    { immediate: true }
);

// 检查当前歌曲是否有视频文件但被关闭了
const hasVideoButClosed = () => {
    if (!songId.value || !currentSongHasVideo.value) {
        return false;
    }

    // 如果当前正在显示视频，则不显示重新打开按钮
    if (currentMusicVideo.value && currentMusicVideo.value.id === songId.value) {
        return false;
    }

    // 有视频文件但没有在播放，显示重新打开按钮
    return true;
};

// 关闭当前音乐视频显示
const pauseVideo = async () => {
    const success = await pauseCurrentMusicVideo();
    if (success) {
        noticeOpen('已关闭视频显示', 2);
    } else {
        noticeOpen('关闭视频失败', 2);
    }
};

// 重新打开当前音乐视频显示
const reopenVideo = async () => {
    const success = await reopenCurrentMusicVideo();
    if (success) {
        noticeOpen('正在重新加载视频', 2);
    } else {
        noticeOpen('重新打开视频失败', 2);
    }
};
</script>
<template>
    <div class="music-video">
        <div class="set-video-container">
            <svg t="1671966797621" class="close" @click="close()" viewBox="102 102 819 819" version="1.1" xmlns="http://www.w3.org/2000/svg" p-id="1965" width="200" height="200" data-v-4ab3cf75="">
                <path
                    d="M576 512l277.333333 277.333333-64 64-277.333333-277.333333L234.666667 853.333333 170.666667 789.333333l277.333333-277.333333L170.666667 234.666667 234.666667 170.666667l277.333333 277.333333L789.333333 170.666667 853.333333 234.666667 576 512z"
                    fill="#ffffff"
                    p-id="1966"
                    data-v-4ab3cf75=""
                ></path>
            </svg>
            <div class="set-video-title">
                <span class="title-cn">添加视频</span>
                <span class="title-en">
                    ADD VIDEO FOR
                    <span style="color: pink">{{ addMusicVideo ? addMusicVideo.name : 'Muisc' }}</span>
                </span>
            </div>
            <div class="set-video-info">
                <div class="bili-account">
                    <div class="account-info">
                        <span class="info-title">BILIBILI ACCOUNT</span>
                        <div class="info" v-if="userStore.biliUser">
                            <img :src="userStore.biliUser.face + '@100w'" alt="" />
                            <div class="my-info">
                                <span class="username">{{ userStore.biliUser.uname }}</span>
                                <span class="vip">大会员：{{ userStore.biliUser.vipStatus ? '已激活' : '未激活' }}</span>
                            </div>
                            <div class="info-back" :class="{ 'info-back2': !userStore.biliUser.vipStatus }">BILIBILI VIP</div>
                        </div>
                        <div class="no-info" v-if="!userStore.biliUser">NONE</div>
                    </div>
                    <div class="account-button" @click="loginOrLogout()">{{ userStore.biliUser ? '退出' : '登录' }}</div>
                </div>
                <div class="video-url">
                    <input v-model="videoUrl" type="text" placeholder="请输入视频链接或BV号" spellcheck="false" />
                </div>
                <div class="video-add">
                    <div class="video-info">
                        <div class="video-quality" v-if="selectedInfo.quality">
                            <span class="quality-title">QUALITY</span>
                            <span class="quality">{{ selectedInfo.quality.substring(3) }}</span>
                        </div>
                        <div class="info-title-cn">视频信息</div>
                        <div class="info-title-en">VIDEO INFO</div>
                        <Transition name="fade">
                            <div class="video" v-if="currentVideoInfo">
                                <div class="info">
                                    <img :src="currentVideoInfo.pic + '@100h'" alt="" />
                                    <div class="other">
                                        <span class="info-name">{{ currentVideoInfo.title }}</span>
                                        <span class="info-author">UP：{{ currentVideoInfo.owner.name }}</span>
                                    </div>
                                </div>
                                <div class="more-video" v-if="currentVideoInfo.pages.length != 1">
                                    <div class="video-p" :class="{ 'opt-selected': selectedInfo.part == item.cid }" v-for="(item, index) in currentVideoInfo.pages">
                                        <span class="p-name" :title="item.part" @click="selectPart(item.cid)">{{ item.part }}</span>
                                    </div>
                                </div>
                                <div class="video-all-quality" v-if="currentVideoInfo.quality">
                                    <div class="quality-list" :class="{ 'opt-selected': selectedInfo.qn == index }" v-for="(item, index) in currentVideoInfo.quality">
                                        <span class="quality-opt" :title="item" @click="selectQuality(item, index)">{{ item }}</span>
                                    </div>
                                </div>
                            </div>
                        </Transition>
                        <Transition name="fade">
                            <div class="no-video" v-if="!currentVideoInfo">NONE</div>
                        </Transition>
                    </div>
                    <div class="video-other">
                        <div class="video-search" @click="search()">搜索</div>
                        <div class="video-delete" @click="deleteConfirm()">删除</div>
                    </div>
                </div>
                <Transition name="fade">
                    <div class="video-timing" v-if="addMusicVideo && currentVideoInfo && selectedInfo.part && selectedInfo.quality">
                        <div class="timing-axis">
                            <span class="music-timing-label">视频插入点</span>
                            <div class="timing-select">
                                <div class="timing-input-row">
                                    <input
                                        class="timing-input"
                                        :value="formatTime(musicTiming)"
                                        spellcheck="false"
                                        @focus="selectTimeInput"
                                        @change="commitMusicTimingInput"
                                        @keydown.enter.prevent="$event.target.blur()"
                                    />
                                </div>
                                <vue-slider
                                    class="music-timing-progress"
                                    v-model="safeMusicTiming"
                                    :min="0"
                                    :max="musicTimingMax"
                                    :interval="0.1"
                                    :process="false"
                                    :silent="true"
                                    :tooltip="'always'"
                                    :tooltipPlacement="'bottom'"
                                    :tooltip-formatter="formatTime"
                                    :lazy="true"
                                    :drag-on-click="true"
                                >
                                    <template v-slot:dot="{ musicTiming }">
                                        <div :class="['custom-dot']"></div>
                                    </template>
                                </vue-slider>
                                <span class="progress-label">音频轴</span>
                            </div>
                            <span class="time-label">{{ songTime2(addMusicVideo.dt) }}</span>
                        </div>
                        <div class="timing-axis">
                            <span class="music-timing-label">视频播放段</span>
                            <div class="timing-select">
                                <div class="timing-input-row">
                                    <input
                                        class="timing-input"
                                        :value="formatTime(videoTiming[0])"
                                        spellcheck="false"
                                        @focus="selectTimeInput"
                                        @change="commitVideoTimingInput($event, 0)"
                                        @keydown.enter.prevent="$event.target.blur()"
                                    />
                                    <span class="timing-input-separator">-</span>
                                    <input
                                        class="timing-input"
                                        :value="formatTime(videoTiming[1])"
                                        spellcheck="false"
                                        @focus="selectTimeInput"
                                        @change="commitVideoTimingInput($event, 1)"
                                        @keydown.enter.prevent="$event.target.blur()"
                                    />
                                </div>
                                <vue-slider
                                    class="music-timing-progress"
                                    v-model="safeVideoTiming"
                                    :min="0"
                                    :max="videoTimingMax"
                                    :min-range="0"
                                    :max-range="safeVideoTimingMaxRange"
                                    :interval="0.1"
                                    :silent="true"
                                    :tooltip="'always'"
                                    :tooltipPlacement="'bottom'"
                                    :tooltip-formatter="formatTime"
                                    :lazy="true"
                                    :drag-on-click="true"
                                >
                                    <template v-slot:dot="{ videoTiming }">
                                        <div :class="['custom-dot']"></div>
                                    </template>
                                </vue-slider>
                                <span class="progress-label">视频轴</span>
                            </div>
                            <span class="time-label">{{ songTime2(currentVideoInfo.duration) }}</span>
                        </div>
                    </div>
                </Transition>
                <Transition name="fade">
                    <div class="add-timing" v-if="selectedInfo.part && selectedInfo.quality" @click="addTiming()">
                        <span class="add-title">添加该时间段</span>
                    </div>
                </Transition>
                <!-- 关闭视频按钮：当视频正在播放时显示 -->
                <Transition name="fade">
                    <div class="pause-video" v-if="hasCurrentVideo()" @click="pauseVideo()">
                        <span class="pause-title">关闭视频显示</span>
                    </div>
                </Transition>
                <!-- 重新打开视频按钮：当有视频但被关闭时显示 -->
                <Transition name="fade">
                    <div class="reopen-video" v-if="hasVideoButClosed()" @click="reopenVideo()">
                        <span class="reopen-title">重新打开视频</span>
                    </div>
                </Transition>
            </div>
            <Transition name="fade">
                <div class="timing-container" v-if="timingList && currentVideoInfo">
                    <div class="timing-list">
                        <TransitionGroup name="list" tag="div">
                            <div class="time" v-for="(item, index) in timingList" :key="item">
                                <span @click="editTiming(item.start, item.videoTiming, item.videoTiming + item.end - item.start)">
                                    M: {{ formatTime(item.start) }} - {{ formatTime(item.end) }}
                                    <br />
                                    V: {{ formatTime(item.videoTiming) }} - {{ formatTime(item.videoTiming + item.end - item.start) }}
                                </span>
                                <svg
                                    @click="deleteTiming(index)"
                                    v-if="!isDownloading"
                                    t="1670569532229"
                                    class="item-delete"
                                    viewBox="150 150 758 758"
                                    version="1.1"
                                    xmlns="http://www.w3.org/2000/svg"
                                    p-id="2597"
                                    width="200"
                                    height="200"
                                    data-v-d79774b1=""
                                >
                                    <path
                                        d="M558.933333 529.066667l285.866667 285.866666-29.866667 29.866667-285.866666-285.866667-285.866667 285.866667-29.866667-29.866667 285.866667-285.866666L213.333333 243.2l29.866667-29.866667 285.866667 285.866667L814.933333 213.333333l29.866667 29.866667-285.866667 285.866667z"
                                        fill="#ffffff"
                                        p-id="2598"
                                        data-v-d79774b1=""
                                    ></path>
                                </svg>
                            </div>
                        </TransitionGroup>
                    </div>
                    <div class="confirm" @click="addConfirm()">
                        <div class="progress" :style="{ left: -(100 - progress) + '%' }" v-if="isDownloading"></div>
                        <span>{{ !isDownloading ? '添加至歌曲' : '缓存中' + progress + '%' }}</span>
                    </div>
                </div>
            </Transition>
            <Transition name="fade">
                <div class="bili-login" v-show="toLogin">
                    <div class="login-mask" @click.stop="closeLogin()"></div>
                    <div class="login">
                        <span class="login-title">BILIBILI ACCOUNT LOGIN</span>
                        <img :src="qrcodeImg" alt="" />
                        <span class="qr-tip">使用哔哩哔哩手机客户端扫描登录</span>
                    </div>
                </div>
            </Transition>
        </div>
    </div>
</template>

<style scoped lang="scss">
.set-video-container {
    width: 450px;
    height: 600px;
    background-color: rgba(44, 50, 51, 1);
    position: absolute;
    top: 50%;
    left: 50%;
    z-index: 999;
    transform: translate(-50%, -50%);
    .close {
        width: 25px;
        height: 25px;
        position: absolute;
        top: 16px;
        right: 15px;
        transition: 0.2s;
        &:hover {
            cursor: pointer;
            opacity: 0.8;
        }
        &:active {
            opacity: 0.6;
        }
    }
    .set-video-title {
        padding: 10px 15px;
        background-color: rgba(0, 0, 0, 0.75);
        display: flex;
        flex-direction: column;
        text-align: left;
        color: white;
        .title-cn {
            font: 18px SourceHanSansCN-Bold;
            line-height: 18px;
        }
        .title-en {
            width: 90%;
            font: 16px Bender-Bold;
            white-space: nowrap;
            overflow: hidden;
            text-overflow: ellipsis;
        }
    }
    .set-video-info {
        padding: 10px 15px;
        .bili-account {
            display: flex;
            flex-direction: row;
            justify-content: space-between;
            .account-info {
                width: 80%;
                height: 80px;
                background-color: rgba(0, 0, 0, 0.55);
                position: relative;
                overflow: hidden;
                .info-title {
                    padding-left: 4px;
                    width: 100%;
                    height: 12px;
                    background-color: rgba(0, 0, 0, 0.75);
                    font: 8px Bender-Bold;
                    color: rgba(255, 255, 255, 0.8);
                    line-height: 12px;
                    text-align: left;
                    position: absolute;
                    top: 0;
                    left: 0;
                }
                .info {
                    width: 100%;
                    height: 100%;
                    display: flex;
                    flex-direction: row;
                    align-items: center;
                    img {
                        margin-top: 9px;
                        margin-left: 14px;
                        width: 45px;
                        height: 45px;
                        border: 1px solid rgba(255, 255, 255, 0.1);
                    }
                    .my-info {
                        margin-top: 9px;
                        margin-left: 12px;
                        display: flex;
                        flex-direction: column;
                        text-align: left;
                        font: 11px SourceHanSansCN-Bold;
                        color: rgba(255, 255, 255, 0.9);
                    }
                    .info-back {
                        font: 8px Bender-Bold;
                        color: rgba(255, 255, 255, 0.8);
                        position: absolute;
                        right: 30px;
                        bottom: 8px;
                        &::after {
                            content: '';
                            width: 14px;
                            height: 3px;
                            background-color: rgba(255, 192, 203, 0.9);
                            position: absolute;
                            right: -20px;
                            bottom: 3px;
                        }
                    }
                    .info-back2 {
                        &::after {
                            background-color: rgba(255, 255, 255, 0.6);
                        }
                    }
                }
                .no-info {
                    font: 14px Bender-Bold;
                    color: rgba(255, 255, 255, 0.8);
                    line-height: 80px;
                }
            }
            .account-button {
                width: 18%;
                height: 80px;
                background-color: rgba(0, 0, 0, 0.55);
                font: 14px SourceHanSansCN-Bold;
                color: rgba(255, 255, 255, 0.9);
                line-height: 80px;
                transition: 0.2s;
                &:hover {
                    cursor: pointer;
                    background-color: rgba(0, 0, 0, 0.35);
                }
                &:active {
                    background-color: rgba(0, 0, 0, 0.65);
                }
            }
        }
        .video-url {
            margin-top: 10px;
            input {
                padding: 0 12px;
                width: 100%;
                height: 30px;
                font: 12px Bender-Bold;
                color: rgba(255, 255, 255, 0.8);
                outline: none;
                border: none;
                background-color: rgba(0, 0, 0, 0.55);
                &::placeholder {
                    font: 12px SourceHanSansCN-Bold;
                }
            }
        }
        .video-add {
            width: 100%;
            display: flex;
            flex-direction: row;
            justify-content: space-between;
            .video-info {
                margin-top: 10px;
                padding: 10px 15px 10px 15px;
                width: 80%;
                background-color: rgba(0, 0, 0, 0.55);
                position: relative;
                .video-quality {
                    display: flex;
                    flex-direction: column;
                    text-align: right;
                    transform: translate(-10px);
                    opacity: 0;
                    animation: video-quality-in 0.1s forwards;
                    @keyframes video-quality-in {
                        0% {
                            transform: translate(-5px);
                        }
                        100% {
                            transform: translate(0px);
                            opacity: 1;
                        }
                    }
                    .quality-title {
                        font: 10px Bender-Bold;
                        color: rgba(255, 255, 255, 0.8);
                    }
                    .quality {
                        font: 22px Bender-Bold;
                        color: rgba(255, 255, 255, 0.9);
                    }
                    position: absolute;
                    top: 10px;
                    right: 15px;
                }
                .info-title-cn {
                    font: 20px SourceHanSansCN-Bold;
                    color: rgba(255, 255, 255, 0.9);
                    text-align: left;
                    line-height: 22px;
                }
                .info-title-en {
                    font: 10px Bender-Bold;
                    color: rgba(255, 255, 255, 0.6);
                    text-align: left;
                }
                .video {
                    margin-top: 6px;
                    width: 100%;
                    display: flex;
                    flex-direction: column;
                    .info {
                        display: flex;
                        flex-direction: row;
                        align-items: center;
                        img {
                            margin-right: 10px;
                            height: 60px;
                            border: 1px solid rgba(255, 255, 255, 0.1);
                        }
                        .other {
                            display: flex;
                            flex-direction: column;
                            text-align: left;
                            .info-name {
                                margin-bottom: 4px;
                                font: 12px SourceHanSansCN-Bold;
                                color: rgba(255, 255, 255, 0.9);
                                overflow: hidden;
                                display: -webkit-box;
                                -webkit-box-orient: vertical;
                                -webkit-line-clamp: 2;
                                word-break: break-all;
                            }
                            .info-author {
                                font: 10px SourceHanSansCN-Bold;
                                color: rgba(255, 255, 255, 0.6);
                                overflow: hidden;
                                display: -webkit-box;
                                -webkit-box-orient: vertical;
                                -webkit-line-clamp: 1;
                                word-break: break-all;
                            }
                        }
                    }
                    .more-video,
                    .video-all-quality {
                        margin-top: 10px;
                        width: 100%;
                        padding-bottom: 6px;
                        overflow-x: auto;
                        overflow-y: hidden;
                        display: flex;
                        flex-direction: row;
                        &::-webkit-scrollbar {
                            height: 4px;
                        }
                        &::-webkit-scrollbar-thumb {
                            background: rgba(255, 255, 255, 0.2);
                            &:hover {
                                cursor: pointer;
                                background-color: rgba(255, 255, 255, 0.4);
                            }
                        }
                        .video-p,
                        .quality-list {
                            margin-right: 10px;
                            padding: 0 4px;
                            width: 70px;
                            border: 1px solid rgba(255, 255, 255, 0.1);
                            &:hover {
                                cursor: pointer;
                                background-color: rgba(255, 255, 255, 0.05);
                            }
                            .p-name,
                            .quality-opt {
                                font: 10px SourceHanSansCN-Bold;
                                color: rgba(255, 255, 255, 0.6);
                                line-height: 30px;
                                overflow: hidden;
                                white-space: nowrap;
                                text-overflow: ellipsis;
                                display: block;
                            }
                        }
                        .opt-selected {
                            background-color: rgba(255, 255, 255, 0.1) !important;
                        }
                    }
                }
                .no-video {
                    width: 100%;
                    height: 100%;
                    font: 14px Bender-Bold;
                    color: rgba(255, 255, 255, 0.8);
                    line-height: 200px;
                    position: absolute;
                    top: 0;
                    left: 0;
                }
            }
            .video-other {
                width: 18%;
                display: flex;
                flex-direction: column;
                justify-content: space-between;
                .video-search {
                    margin: 10px 0;
                }
                .video-search,
                .video-delete {
                    width: 100%;
                    height: 48%;
                    background-color: rgba(0, 0, 0, 0.55);
                    font: 14px SourceHanSansCN-Bold;
                    color: rgba(255, 255, 255, 0.9);
                    line-height: 95px;
                    transition: 0.2s;
                    &:hover {
                        cursor: pointer;
                        background-color: rgba(0, 0, 0, 0.35);
                    }
                    &:active {
                        background-color: rgba(0, 0, 0, 0.65);
                    }
                }
            }
        }
        .video-timing {
            margin-top: 10px;
            .timing-axis {
                display: flex;
                flex-direction: row;
                align-items: flex-start;
                &:first-child {
                    margin-bottom: 15px;
                }
                .music-timing-label {
                    margin-right: 8px;
                    font: 12px SourceHanSansCN-Bold;
                    color: rgba(255, 255, 255, 0.9);
                    white-space: nowrap;
                }
                .timing-select {
                    margin-top: 8px;
                    width: 100%;
                    display: flex;
                    flex-direction: column;
                    .timing-input-row {
                        margin-bottom: 10px;
                        display: flex;
                        flex-direction: row;
                        align-items: center;
                        gap: 6px;
                        .timing-input {
                            width: 56px;
                            height: 22px;
                            padding: 0 5px;
                            border: 1px solid rgba(255, 255, 255, 0.12);
                            outline: none;
                            background-color: rgba(0, 0, 0, 0.35);
                            color: rgba(255, 255, 255, 0.82);
                            font: 11px Bender-Bold;
                            text-align: center;
                            &:focus {
                                border-color: rgba(255, 255, 255, 0.32);
                            }
                        }
                        .timing-input-separator {
                            color: rgba(255, 255, 255, 0.55);
                            font: 11px Bender-Bold;
                        }
                    }
                    .music-timing-progress {
                        width: 100% !important;
                        height: 4px !important;
                        background-color: rgba(0, 0, 0, 0.4);
                        transition: 0.2s;
                    }
                    .progress-label {
                        margin-top: 5px;
                        font: 10px SourceHanSansCN-Bold;
                        color: rgba(255, 255, 255, 0.7);
                    }
                }
                .time-label {
                    margin-top: 1px;
                    margin-left: 8px;
                    font: 12px Bender-Bold;
                    color: rgba(255, 255, 255, 0.7);
                }
            }
            .custom-dot {
                width: 100%;
                height: 100%;
                border-radius: 0;
                background-color: rgb(189, 189, 189);
                transition: all 0.3s;
            }
        }
        .add-timing {
            margin-top: 15px;
            padding: 5px;
            width: 100%;
            border: 1px solid rgba(255, 255, 255, 0.1);
            background-color: rgba(0, 0, 0, 0.55);
            position: relative;
            &:hover {
                cursor: pointer;
                background-color: rgba(0, 0, 0, 0.4);
            }
            &:active {
                background-color: rgba(0, 0, 0, 0.2);
            }
            .add-title {
                font: 12px SourceHanSansCN-Bold;
                color: rgba(255, 255, 255, 0.7);
            }
        }
        .pause-video {
            margin-top: 10px;
            padding: 5px;
            width: 100%;
            border: 1px solid rgba(255, 192, 203, 0.2);
            background-color: rgba(255, 192, 203, 0.1);
            position: relative;
            &:hover {
                cursor: pointer;
                background-color: rgba(255, 192, 203, 0.15);
            }
            &:active {
                background-color: rgba(255, 192, 203, 0.25);
            }
            .pause-title {
                font: 12px SourceHanSansCN-Bold;
                color: rgba(255, 192, 203, 0.9);
            }
        }
        .reopen-video {
            margin-top: 10px;
            padding: 5px;
            width: 100%;
            border: 1px solid rgba(144, 238, 144, 0.3);
            background-color: rgba(144, 238, 144, 0.1);
            position: relative;
            &:hover {
                cursor: pointer;
                background-color: rgba(144, 238, 144, 0.15);
            }
            &:active {
                background-color: rgba(144, 238, 144, 0.25);
            }
            .reopen-title {
                font: 12px SourceHanSansCN-Bold;
                color: rgba(144, 238, 144, 0.9);
            }
        }
    }
}
.timing-container {
    width: 160px;
    position: absolute;
    right: -170px;
    bottom: 0;
    .confirm {
        margin-top: 10px;
        width: 100%;
        padding: 8px 12px;
        background-color: rgba(44, 50, 51, 1);
        font: 12px SourceHanSansCN-Bold;
        color: rgba(255, 255, 255, 0.8);
        position: relative;
        overflow: hidden;
        &::before {
            content: '';
            width: 4px;
            height: 4px;
            background-color: white;
            position: absolute;
            top: 2px;
            left: -4px;
            z-index: 1;
            transition: 0.1s ease-out;
        }
        &::after {
            content: '';
            width: 4px;
            height: 4px;
            background-color: white;
            position: absolute;
            bottom: 2px;
            right: -4px;
            z-index: 1;
            transition: 0.1s ease-out;
        }
        &:hover {
            cursor: pointer;
            background-color: rgb(26, 26, 26);
            &::before {
                left: calc(100% - 6px);
                transition: 0.15s ease-out;
            }
            &::after {
                right: calc(100% - 6px);
                transition: 0.15s ease-out;
            }
        }
        &:active {
            background-color: rgb(61, 68, 70);
        }
        .progress {
            width: 100%;
            height: 100%;
            background-color: rgba(0, 0, 0, 0.6);
            position: absolute;
            top: 0;
            left: 0;
            z-index: 0;
            transition: 0.2s;
        }
    }
    .timing-list {
        width: 100%;
        max-height: 432px;
        overflow: auto;
        &::-webkit-scrollbar {
            display: none;
        }
        .time {
            display: flex;
            flex-direction: row;
            align-items: center;
            justify-content: space-between;
            margin-top: 10px;
            padding: 8px 12px;
            background-color: rgba(44, 50, 51);
            font: 12px Bender-Bold;
            color: rgba(255, 255, 255, 0.8);
            span {
                &:hover {
                    cursor: pointer;
                }
            }
            svg {
                width: 18px;
                height: 18px;
                &:hover {
                    cursor: pointer;
                    opacity: 0.8;
                }
            }
        }
    }
}
.bili-login {
    width: 100%;
    height: 100%;
    position: absolute;
    top: 0;
    left: 0;
    .login-mask {
        width: 100%;
        height: 100%;
        background-color: rgb(0, 0, 0, 0.15);
        position: absolute;
        top: 0;
        left: 0;
    }
    .login {
        width: 230px;
        height: 230px;
        background-color: rgba(16, 16, 18, 1);
        box-shadow: 0 0 16px 4px rgba(0, 0, 0, 0.6);
        display: flex;
        flex-direction: column;
        justify-content: center;
        align-items: center;
        position: absolute;
        top: 50%;
        left: 50%;
        transform: translate(-50%, -50%);
        opacity: 0;
        animation: login 0.15s cubic-bezier(0.3, 0.79, 0.55, 0.99) forwards;
        @keyframes login {
            18% {
                opacity: 0;
            }
            20% {
                opacity: 1;
            }
            38% {
                opacity: 1;
            }
            40% {
                opacity: 0;
            }
            58% {
                opacity: 0;
            }
            60% {
                opacity: 1;
            }
            78% {
                opacity: 1;
            }
            80% {
                opacity: 0;
            }
            98% {
                opacity: 0;
            }
            100% {
                opacity: 1;
            }
        }
        .login-title {
            padding-left: 4px;
            width: 100%;
            height: 16px;
            background-color: rgba(0, 0, 0, 0.75);
            font: 10px Bender-Bold;
            color: rgba(255, 255, 255, 0.8);
            line-height: 16px;
            text-align: left;
            position: absolute;
            top: 0;
            left: 0;
        }
        img {
            margin-top: 16px;
            width: 150px;
            height: 150px;
        }
        .qr-tip {
            margin-top: 10px;
            font: 10px SourceHanSansCN-Bold;
            color: rgba(255, 255, 255, 0.8);
        }
    }
}
.video-player {
    width: 200px;
    height: 350px;
    position: absolute;
    top: 100px;
}
.fade-enter-active,
.fade-leave-active {
    transition: 0.2s;
}
.fade-enter-from,
.fade-leave-to {
    transform: scale(0.9);
    opacity: 0;
}

.list-move,
.list-enter-active,
.list-leave-active {
    transition: all 0.2s ease;
}
.list-enter-from,
.list-leave-to {
    opacity: 0;
}
.list-leave-active {
    position: absolute;
}
</style>
