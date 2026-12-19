import { onScopeDispose, ref, watch } from 'vue'

function normalizeSource(source) {
    return typeof source === 'string' ? source.trim() : ''
}

function canPreloadSource(source) {
    return !source.startsWith('data:') && !source.startsWith('blob:')
}

export function useStableImageSource(sourceRef) {
    const displayedSource = ref('')
    let loadToken = 0
    let activeImage = null

    const detachActiveImage = () => {
        if (!activeImage) return
        activeImage.onload = null
        activeImage.onerror = null
        activeImage = null
    }

    onScopeDispose(() => {
        loadToken += 1
        detachActiveImage()
    })

    watch(
        sourceRef,
        (source, _previousSource, onCleanup) => {
            const nextSource = normalizeSource(source)
            const token = ++loadToken
            detachActiveImage()

            if (!nextSource) {
                displayedSource.value = ''
                return
            }
            if (nextSource === displayedSource.value) return
            if (!canPreloadSource(nextSource) || typeof Image === 'undefined') {
                displayedSource.value = nextSource
                return
            }

            const image = new Image()
            activeImage = image
            let settled = false
            let decodeStarted = false
            const cleanup = () => {
                image.onload = null
                image.onerror = null
                if (activeImage === image) activeImage = null
            }
            const commit = () => {
                if (settled || token !== loadToken) return
                settled = true
                cleanup()
                displayedSource.value = nextSource
            }
            const commitAfterDecode = () => {
                if (settled || decodeStarted || token !== loadToken) return
                decodeStarted = true
                if (typeof image.decode === 'function') {
                    image.decode().then(commit).catch(commit)
                } else {
                    commit()
                }
            }

            onCleanup(() => {
                settled = true
                cleanup()
            })

            image.decoding = 'async'
            image.onload = commitAfterDecode
            image.onerror = commit
            image.src = nextSource
            if (image.complete) commitAfterDecode()
        },
        { immediate: true }
    )

    return displayedSource
}
