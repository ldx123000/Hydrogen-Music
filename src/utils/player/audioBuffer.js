// decodeAudioData 会接管输入。IPC 每次返回独立数据，只有子视图需要拷贝有效区间。
export function takeAudioBuffer(payload) {
    if (payload instanceof ArrayBuffer) return payload
    if (ArrayBuffer.isView(payload)) {
        const { buffer, byteOffset, byteLength } = payload
        if (byteOffset === 0 && byteLength === buffer.byteLength) return buffer
        return buffer.slice(byteOffset, byteOffset + byteLength)
    }
    if (payload?.type === 'Buffer' && Array.isArray(payload.data)) return new Uint8Array(payload.data).buffer
    throw new Error('音频二进制数据格式不可用')
}
