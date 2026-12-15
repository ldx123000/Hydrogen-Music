export const SONG_SORT_DEFAULT = 'default'

const textCollator = new Intl.Collator('zh-CN-u-co-pinyin', {
    sensitivity: 'base',
    numeric: true,
})
const initialCollator = new Intl.Collator('en', {
    sensitivity: 'base',
    numeric: true,
})
const pinyinInitialBoundaries = [
    ['A', '阿'], ['B', '八'], ['C', '嚓'], ['D', '咑'], ['E', '妸'],
    ['F', '发'], ['G', '旮'], ['H', '哈'], ['J', '丌'], ['K', '咔'],
    ['L', '垃'], ['M', '妈'], ['N', '拏'], ['O', '噢'], ['P', '妑'],
    ['Q', '七'], ['R', '呥'], ['S', '仨'], ['T', '它'], ['W', '穵'],
    ['X', '夕'], ['Y', '丫'], ['Z', '帀'],
]
const initialCache = new Map()

const getTextInitial = text => {
    const [firstCharacter] = text
    if (initialCache.has(firstCharacter)) return initialCache.get(firstCharacter)

    let initial = '~'
    if (/^[a-z]$/i.test(firstCharacter)) return firstCharacter.toUpperCase()
    if (/^[0-9]$/.test(firstCharacter)) return '0'
    if (/^\p{Script=Han}$/u.test(firstCharacter)) {
        initial = 'A'
        pinyinInitialBoundaries.forEach(([letter, boundary]) => {
            if (textCollator.compare(firstCharacter, boundary) >= 0) initial = letter
        })
    }
    initialCache.set(firstCharacter, initial)
    return initial
}

export function createSongSortOptions(timeLabel = '') {
    const options = [
        { label: '默认顺序', value: SONG_SORT_DEFAULT },
        { label: '歌曲首字母 A-Z', value: 'title-asc' },
        { label: '歌曲首字母 Z-A', value: 'title-desc' },
        { label: '歌手首字母 A-Z', value: 'artist-asc' },
        { label: '歌手首字母 Z-A', value: 'artist-desc' },
    ]

    if (timeLabel) {
        options.push(
            { label: `${timeLabel} LATEST FIRST`, value: 'time-desc' },
            { label: `${timeLabel} EARLIEST FIRST`, value: 'time-asc' },
        )
    }

    return options
}

// 只提取一次排序字段。排序后保留两个下标，搜索结果仍指向完整播放队列。
export function createSortedSongEntries(songs, mode, {
    getTitle = song => song?.name,
    getArtist = song => song?.ar?.map(artist => artist.name).join('/'),
    getTime = () => 0,
} = {}) {
    if (!Array.isArray(songs)) return []
    const entries = songs.map((song, sourceIndex) => ({ song, sourceIndex, queueIndex: sourceIndex }))
    if (mode === SONG_SORT_DEFAULT) return entries

    const sort = /^(title|artist|time)-(asc|desc)$/.exec(mode)
    if (!sort) return entries
    const [, field, order] = sort
    const read = { title: getTitle, artist: getArtist, time: getTime }[field]
    const byTime = field === 'time'
    const direction = order === 'desc' ? -1 : 1
    const keys = entries.map(({ song }) => {
        const value = read(song)
        if (byTime) {
            const time = Number(value)
            return Number.isFinite(time) && time > 0 ? time : null
        }
        const text = String(value || '').trim()
        return text ? { text, initial: getTextInitial(text) } : null
    })
    entries.sort((a, b) => {
        const left = keys[a.sourceIndex]
        const right = keys[b.sourceIndex]
        if (left === null) return right === null ? 0 : 1
        if (right === null) return -1
        const comparison = byTime ? left - right
            : initialCollator.compare(left.initial, right.initial) || textCollator.compare(left.text, right.text)
        return comparison * direction
    })
    entries.forEach((entry, index) => { entry.queueIndex = index })
    return entries
}
