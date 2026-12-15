function wmaFrameDurationMs(format) {
    const track = format?.trackInfo?.find(item => item.audio)
    const rate = track?.audio.samplingFrequency
    if (!rate || (track.codecId !== '0x0160' && track.codecId !== '0x0161')) return null

    // WMA v1/v2 frame sizes follow FFmpeg's ff_wma_get_frame_len_bits.
    let samples = 2048
    if (rate <= 16000) samples = 512
    else if (rate <= 22050 || (track.codecId === '0x0160' && rate <= 32000)) samples = 1024
    return samples * 1000 / rate
}

function findUtf16Terminator(bytes, start) {
    // A Uint8Array view can start at an odd byte offset in the backing buffer.
    for (let offset = start; offset < bytes.length; offset += 2) {
        if (bytes.readUInt16LE(offset) === 0) return offset
    }
    return -1
}

function decodeAsfLyrics(value, format) {
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
    const [timeFormat, contentType] = bytes
    if (bytes.length < 8 || bytes.length % 2 || contentType !== 1) return null
    if (timeFormat !== 1 && timeFormat !== 2) return null

    // ASF_FLAT_SYNCHRONISED_LYRICS: two bytes, DWORD payload length, UTF-16LE description.
    const descriptionEnd = findUtf16Terminator(bytes, 6)
    let offset = descriptionEnd + 2
    if (descriptionEnd < 0 || bytes.readUInt32LE(2) !== bytes.length - offset) {
        // Also recognize an empty description followed by the DWORD length.
        if (bytes.readUInt16LE(2) !== 0 || bytes.readUInt32LE(4) !== bytes.length - 8) return null
        offset = 8
    }

    const syncText = []
    while (offset < bytes.length) {
        const end = findUtf16Terminator(bytes, offset)
        if (end < 0 || end + 6 > bytes.length) return null
        const text = bytes.toString('utf16le', offset, end)
        const timestamp = bytes.readUInt32LE(end + 2)
        syncText.push({ text, timestamp })
        offset = end + 6
    }

    if (timeFormat === 1) {
        const frameMs = wmaFrameDurationMs(format)
        if (frameMs === null) return syncText.map(entry => entry.text).join('\n')
        for (const entry of syncText) entry.timestamp *= frameMs
    }
    return { syncText }
}

module.exports = { decodeAsfLyrics }
