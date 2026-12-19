/**
 * 原生时间处理工具 - 替代 dayjs
 * 提供常用的时间格式化和计算功能
 */

/**
 * 格式化时间
 * @param {Date|string|number} date - 时间对象、时间戳或时间字符串
 * @param {string} format - 格式化模板，支持 YYYY MM DD HH mm ss
 * @returns {string} 格式化后的时间字符串
 */
export function formatTime(date, format = 'YYYY-MM-DD HH:mm:ss') {
    const d = new Date(date);
    
    if (isNaN(d.getTime())) {
        return '';
    }

    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    const hours = String(d.getHours()).padStart(2, '0');
    const minutes = String(d.getMinutes()).padStart(2, '0');
    const seconds = String(d.getSeconds()).padStart(2, '0');

    return format
        .replace('YYYY', year)
        .replace('MM', month)
        .replace('DD', day)
        .replace('HH', hours)
        .replace('mm', minutes)
        .replace('ss', seconds);
}

/**
 * 格式化持续时间（秒转换为 mm:ss 或 HH:mm:ss）
 * @param {number} duration - 持续时间（秒）
 * @param {boolean} showHours - 是否显示小时，默认自动判断
 * @returns {string} 格式化的持续时间
 */
export function formatDuration(duration, showHours = null) {
    if (!duration || duration < 0) {
        return '00:00';
    }

    const hours = Math.floor(duration / 3600);
    const minutes = Math.floor((duration % 3600) / 60);
    const seconds = Math.floor(duration % 60);

    const shouldShowHours = showHours !== null ? showHours : hours > 0;

    if (shouldShowHours) {
        return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    } else {
        return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    }
}

/**
 * 格式化歌曲时长（毫秒转 mm:ss / HH:mm:ss）。
 * 兼容历史播放器工具中的 songTime 导出。
 */
export function songTime(dt) {
    if (dt) {
        if (dt == 0 || dt == '--') return dt;
        const seconds = Math.floor(dt / 1000);
        return formatDuration(seconds);
    }
}

/**
 * 格式化播放进度（秒转 mm:ss）。
 * 兼容历史播放器工具中的 songTime2 导出。
 */
export function songTime2(time) {
    let min = Math.floor(time / 60);
    let sec = Math.floor(time % 60);
    if (sec == 60) {
        sec = 0;
        min++;
    }
    if (min < 10) min = '0' + min;
    if (sec < 10) sec = '0' + sec;
    return min + ':' + sec;
}
