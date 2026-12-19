import pinia from '../store/pinia'
import { useOtherStore } from '../store/otherStore'

let currentCallback = null

function getOtherStore() {
    return useOtherStore(pinia)
}

export function dialogOpen(header, text, callback) {
    dialogSetter(header, text)
    currentCallback = typeof callback === 'function' ? callback : null
    getOtherStore().dialogShow = true
}

export function dialogClose() {
    getOtherStore().dialogShow = false
}

export function dialogSetter(header, text) {
    const store = getOtherStore()
    store.dialogHeader = header
    store.dialogText = text
}

export function dialogClear() {
    const store = getOtherStore()
    store.dialogHeader = null
    store.dialogText = null
}

export function dialogCancel() {
    const callback = currentCallback
    currentCallback = null
    dialogClose()
    dialogClear()
    if (typeof callback === 'function') callback(false)
}

export function dialogConfirm() {
    const callback = currentCallback
    currentCallback = null
    dialogClose()
    dialogClear()
    if (typeof callback === 'function') callback(true)
}

export function noticeOpen(text, duration = 2) {
    getOtherStore().openNotice(text, duration)
}
