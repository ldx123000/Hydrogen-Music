import { parseBlob, selectCover } from 'music-metadata'
import { embeddedLyricCandidates, selectBestLyricCandidate } from '@shared/shared/embeddedLyrics.mjs'

const BLOCK_SIZE = 32 * 1024
const MAX_TAG_BYTES = 8 * 1024 * 1024

export async function readUploadCover(file) {
    const { common } = await parseBlob(file, { duration: false, maxMemoryAllocation: MAX_TAG_BYTES })
    const picture = selectCover(common.picture)
    if (!picture?.data?.length || picture.data.length > MAX_TAG_BYTES) return ''
    const bitmap = await createImageBitmap(new Blob([picture.data], { type: picture.format }))
    try {
        const scale = Math.min(1, 512 / Math.max(bitmap.width, bitmap.height))
        const canvas = document.createElement('canvas')
        canvas.width = Math.max(1, Math.round(bitmap.width * scale))
        canvas.height = Math.max(1, Math.round(bitmap.height * scale))
        canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height)
        return canvas.toDataURL('image/jpeg', 0.85)
    } finally {
        bitmap.close()
    }
}

// SAF 文档没有文件路径。按 Blob.slice 的约定只读取解析器需要的区间，保留文件头和最近一块。
// 例如 M4A 可以从文件头直接跳到末尾的 moov，无需把 mdat 送到 WebView。
async function openAudioTags(plugin, uri) {
    let last
    let remaining = MAX_TAG_BYTES
    async function readBlock(start, length) {
        if (length > remaining) throw new Error('音频标签超出读取上限')
        const result = await plugin.readTagChunk({ uri, offset: start, length })
        const bytes = atob(result.data)
        if (!bytes.length) throw new Error('无法读取音频标签')
        const data = new Uint8Array(bytes.length)
        for (let i = 0; i < bytes.length; i++) data[i] = bytes.charCodeAt(i)
        remaining -= data.length
        return { start, data, size: result.size, name: result.name }
    }

    // 解析器会先探测尾部标签再回到文件头，避免反复跨桥拷贝同一段字节。
    const head = await readBlock(0, BLOCK_SIZE)
    const { size, name } = head
    async function read(start, end) {
        const length = end - start
        if (length > MAX_TAG_BYTES) throw new Error('音频标签过大')
        const result = new Uint8Array(length)
        for (let at = start; at < end;) {
            let block = at < head.data.length ? head : last
            if (!block || at < block.start || at >= block.start + block.data.length) {
                const length = Math.min(size - at, Math.max(BLOCK_SIZE, Math.min(end - at, 256 * 1024)))
                last = block = await readBlock(at, length)
            }
            const offset = at - block.start
            const count = Math.min(end - at, block.data.length - offset)
            result.set(block.data.subarray(offset, offset + count), at - start)
            at += count
        }
        return result.buffer
    }
    function range(start, end) {
        return {
            size: end - start,
            slice(from, to = end - start) {
                return range(start + from, Math.min(start + to, end))
            },
            arrayBuffer: () => read(start, end),
            text: async () => new TextDecoder().decode(await read(start, end)),
        }
    }
    return { ...range(0, size), name }
}

export async function readEmbeddedLyric(plugin, uri) {
    const audio = await openAudioTags(plugin, uri)
    const metadata = await parseBlob(audio, { duration: false, skipCovers: true, maxMemoryAllocation: MAX_TAG_BYTES })
    const openMp4 = /\.(m4a|mp4|mpeg4)$/i.test(audio.name) ? () => audio : null
    const candidates = await embeddedLyricCandidates(metadata, openMp4)
    return selectBestLyricCandidate(candidates)?.text || ''
}
