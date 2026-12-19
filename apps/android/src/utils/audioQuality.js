// MediaStore 和部分文件提供器只返回码率，缺失的音质参数不显示为零。
export function formatLocalQuality(sampleRate, bitsPerSample, bitrate) {
    const labels = []
    if (sampleRate > 0) labels.push(sampleRate + ' kHz')
    if (bitsPerSample > 0) labels.push(bitsPerSample + ' bit')
    if (bitrate > 0) labels.push(Math.round(bitrate) + ' kbps')
    return labels.join(' / ')
}
