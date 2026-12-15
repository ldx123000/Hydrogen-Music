const { openAsBlob } = require('node:fs')

// Read only the headers along the iTunes metadata path. Audio and artwork stay on disk.
async function* atoms(parent) {
    for (let offset = 0; offset + 8 <= parent.size;) {
        const header = Buffer.from(await parent.slice(offset, offset + 16).arrayBuffer())
        const size = header.readUInt32BE()
        const headerSize = size === 1 ? 16 : 8
        if (header.length < headerSize) return
        const length = size === 1 ? Number(header.readBigUInt64BE(8)) : size || parent.size - offset
        if (length < headerSize || length > parent.size - offset) return
        const type = header.toString('latin1', 4, 8)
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
async function readMp4Lyrics(filePath) {
    let parent = await openAsBlob(filePath)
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
        const kind = Buffer.from(await data.slice(0, 4).arrayBuffer()).readUInt32BE()
        const value = data.slice(8) // data type and locale
        if (kind === 0) return new Uint8Array(await value.arrayBuffer())
        if (kind === 2) return new TextDecoder('utf-16be').decode(await value.arrayBuffer())
    }
}

module.exports = { readMp4Lyrics }
