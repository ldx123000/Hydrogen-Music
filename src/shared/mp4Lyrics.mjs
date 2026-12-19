// Read only the headers along the iTunes metadata path. Audio and artwork stay on disk.
async function* atoms(parent) {
    for (let offset = 0; offset + 8 <= parent.size;) {
        const header = new DataView(await parent.slice(offset, offset + 16).arrayBuffer())
        const size = header.getUint32(0)
        const headerSize = size === 1 ? 16 : 8
        if (header.byteLength < headerSize) return
        const length = size === 1 ? Number(header.getBigUint64(8)) : size || parent.size - offset
        if (length < headerSize || length > parent.size - offset) return
        const type = String.fromCharCode(...new Uint8Array(header.buffer, 4, 4))
        const body = parent.slice(offset + headerSize, offset + length)
        yield { type, body }
        offset += length
    }
}

async function findAtom(parent, name) {
    for await (const { type, body } of atoms(parent)) {
        if (type === name) return body
    }
}

// music-metadata skips type 0 (untyped bytes) and type 2 (UTF-16BE) lyric values.
export async function readMp4Lyrics(parent) {
    for (const name of ['moov', 'udta', 'meta', 'ilst']) {
        parent = await findAtom(parent, name)
        if (!parent) return
        if (name === 'meta') parent = parent.slice(4) // version and flags
    }

    for await (const { type, body } of atoms(parent)) {
        if (type === '----') {
            const mean = await findAtom(body, 'mean')
            const name = await findAtom(body, 'name')
            if (!mean || await mean.slice(4).text() !== 'com.apple.iTunes') continue
            if (!name || (await name.slice(4).text()).toLowerCase() !== 'lyrics') continue
        } else if (type !== '©lyr') {
            continue
        }

        const data = await findAtom(body, 'data')
        if (!data || data.size <= 8) continue
        const kind = new DataView(await data.slice(0, 4).arrayBuffer()).getUint32(0)
        const value = data.slice(8) // data type and locale
        if (kind === 0) return new Uint8Array(await value.arrayBuffer())
        if (kind === 2) return new TextDecoder('utf-16be').decode(await value.arrayBuffer())
    }
}
