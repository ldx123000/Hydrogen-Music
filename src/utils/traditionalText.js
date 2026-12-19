const COMMON_SKIP_SELECTORS = [
    'script',
    'style',
    'noscript',
    'svg',
    'canvas',
    '.ignore-opencc',
    '[data-opencc-ignore="true"]',
]
const COMMON_SKIP_SELECTOR = COMMON_SKIP_SELECTORS.join(',')
const TEXT_SKIP_SELECTOR = [
    ...COMMON_SKIP_SELECTORS,
    'textarea',
    'select',
    'option',
    'pre',
    'code',
    'kbd',
    'samp',
    '[contenteditable="true"]',
].join(',')
const CONVERTIBLE_ATTRIBUTES = ['placeholder', 'title', 'aria-label', 'alt']
const TRADITIONAL_TEXT_TARGETS = new Set(['hk', 'tw', 'twp', 't'])
const CHINESE_CHAR_PATTERN = /[\u3400-\u9fff\uf900-\ufaff]/
const HK_FONT_PATTERN = /[\u6e2f\u6fb3]|\b(Hong\s*Kong|Macau|Macao)\b|(?:[A-Za-z]|^|[-_\s])(?:HK|MO)(?:[-_\s]|$)/i
const TW_FONT_PATTERN = /[\u7e41\u50b3\u81fa\u53f0]|\b(Traditional|Taiwan)\b|(?:[A-Za-z]|^|[-_\s])(?:TC|TW)(?:[-_\s]|$)/i

let enabled = false
let currentTarget = ''
let converter = null
let observer = null
let applyingConversion = false
let openccModulePromise = null
let modeToken = 0
let originalHtmlLang = null
const originalTextByNode = new WeakMap()
const originalAttributesByElement = new WeakMap()

function hasChineseText(text) {
    return CHINESE_CHAR_PATTERN.test(String(text || ''))
}

function normalizeFontText(...parts) {
    return parts
        .map(part => String(part || ''))
        .filter(Boolean)
        .join(' ')
}

function loadOpenCCModule() {
    if (!openccModulePromise) openccModulePromise = import('opencc-js/cn2t')
    return openccModulePromise
}

function getTraditionalTextTargetForFont(fontName = '', fontLabel = '') {
    const text = normalizeFontText(fontName, fontLabel)
    if (!text) return ''
    if (HK_FONT_PATTERN.test(text)) return 'hk'
    if (TW_FONT_PATTERN.test(text)) return 'twp'
    return ''
}

function getRootElement() {
    if (typeof document === 'undefined') return null
    return document.body || document.documentElement
}

function getElementForNode(node) {
    if (!node) return null
    if (node.nodeType === 1) return node
    return node.parentElement || null
}

function shouldSkipTextNode(node) {
    const element = getElementForNode(node)
    return !element || !!element.closest?.(TEXT_SKIP_SELECTOR)
}

function shouldSkipElementAttributes(element) {
    return !element || !!element.closest?.(COMMON_SKIP_SELECTOR)
}

function convertTextNode(node) {
    if (!enabled || !converter || !node || node.nodeType !== 3 || shouldSkipTextNode(node)) return

    const currentText = node.nodeValue || ''
    if (!hasChineseText(currentText)) return

    const record = originalTextByNode.get(node)
    if (record && currentText === record.converted) return

    const originalText = currentText
    const convertedText = converter(originalText)
    if (convertedText === originalText) {
        if (record) originalTextByNode.delete(node)
        return
    }

    originalTextByNode.set(node, { original: originalText, converted: convertedText })
    applyingConversion = true
    try {
        node.nodeValue = convertedText
    } finally {
        applyingConversion = false
    }
}

function convertElementAttributes(element, skipAncestorCheck = false) {
    if (!enabled || !converter || !element || element.nodeType !== 1) return
    if (!skipAncestorCheck && shouldSkipElementAttributes(element)) return

    let elementAttributes = originalAttributesByElement.get(element)
    for (const attribute of CONVERTIBLE_ATTRIBUTES) {
        const currentValue = element.getAttribute(attribute)
        if (!currentValue || !hasChineseText(currentValue)) continue

        const record = elementAttributes?.get(attribute)
        if (record && currentValue === record.converted) continue

        const originalValue = currentValue
        const convertedValue = converter(originalValue)
        if (convertedValue === originalValue) {
            if (record) elementAttributes.delete(attribute)
            continue
        }

        if (!elementAttributes) {
            elementAttributes = new Map()
            originalAttributesByElement.set(element, elementAttributes)
        }
        elementAttributes.set(attribute, { original: originalValue, converted: convertedValue })

        applyingConversion = true
        try {
            element.setAttribute(attribute, convertedValue)
        } finally {
            applyingConversion = false
        }
    }
}

function convertTree(root) {
    if (!root) return

    if (root.nodeType === 3) {
        convertTextNode(root)
        return
    }

    if (root.nodeType !== 1 && root.nodeType !== 9) return

    if (root.nodeType === 1) {
        if (shouldSkipElementAttributes(root)) return
        convertElementAttributes(root, true)
    }

    if (typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return

    const showMask = (typeof NodeFilter !== 'undefined' ? (NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT) : 5)
    const filterAccept = typeof NodeFilter !== 'undefined' ? NodeFilter.FILTER_ACCEPT : 1
    const filterReject = typeof NodeFilter !== 'undefined' ? NodeFilter.FILTER_REJECT : 2

    const walker = document.createTreeWalker(root, showMask, {
        acceptNode(node) {
            if (node.nodeType === 1 && node.matches?.(COMMON_SKIP_SELECTOR)) {
                return filterReject
            }
            return filterAccept
        },
    })

    while (walker.nextNode()) {
        const current = walker.currentNode
        if (current.nodeType === 1) {
            convertElementAttributes(current, true)
        } else if (current.nodeType === 3) {
            convertTextNode(current)
        }
    }
}

function restoreElementAttributes(element) {
    const attributes = originalAttributesByElement.get(element)
    if (!attributes) return
    for (const [attribute, record] of attributes.entries()) {
        if (element.getAttribute(attribute) === record.converted) {
            element.setAttribute(attribute, record.original)
        }
    }
    originalAttributesByElement.delete(element)
}

function restoreTextNode(node) {
    const record = originalTextByNode.get(node)
    if (!record) return
    if (node.nodeValue === record.converted) {
        node.nodeValue = record.original
    }
    originalTextByNode.delete(node)
}

function restoreConvertedContent(root = getRootElement()) {
    if (!root || typeof document === 'undefined' || typeof document.createTreeWalker !== 'function') return

    const showMask = (typeof NodeFilter !== 'undefined' ? (NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT) : 5)
    applyingConversion = true
    try {
        if (root.nodeType === 1) restoreElementAttributes(root)
        else if (root.nodeType === 3) restoreTextNode(root)

        const walker = document.createTreeWalker(root, showMask)
        while (walker.nextNode()) {
            const current = walker.currentNode
            if (current.nodeType === 1) restoreElementAttributes(current)
            else if (current.nodeType === 3) restoreTextNode(current)
        }
    } finally {
        applyingConversion = false
    }
}

function disconnectObserver() {
    observer?.disconnect()
    observer = null
}

function observeMutations(root) {
    disconnectObserver()
    if (typeof MutationObserver === 'undefined' || !root) return

    observer = new MutationObserver(mutations => {
        if (applyingConversion || !enabled) return

        for (const mutation of mutations) {
            if (mutation.type === 'characterData') {
                convertTextNode(mutation.target)
                continue
            }

            if (mutation.type === 'attributes') {
                convertElementAttributes(mutation.target)
                continue
            }

            mutation.addedNodes.forEach(node => convertTree(node))
        }
    })

    observer.observe(root, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: CONVERTIBLE_ATTRIBUTES,
    })
}

function setHtmlLang(target) {
    const html = typeof document !== 'undefined' ? document.documentElement : null
    if (!html) return
    if (originalHtmlLang === null) originalHtmlLang = html.getAttribute('lang') || ''
    html.setAttribute('lang', target === 'hk' ? 'zh-HK' : 'zh-TW')
}

function restoreHtmlLang() {
    const html = typeof document !== 'undefined' ? document.documentElement : null
    if (!html || originalHtmlLang === null) return
    if (originalHtmlLang) html.setAttribute('lang', originalHtmlLang)
    else html.removeAttribute('lang')
    originalHtmlLang = null
}

function setTraditionalTextMode(target = '') {
    const normalizedTarget = TRADITIONAL_TEXT_TARGETS.has(target) ? target : ''
    const token = ++modeToken
    const root = getRootElement()
    if (!root) return

    if (!normalizedTarget) {
        enabled = false
        currentTarget = ''
        converter = null
        disconnectObserver()
        restoreConvertedContent()
        restoreHtmlLang()
        return
    }

    if (enabled && currentTarget === normalizedTarget && converter) {
        convertTree(root)
        return
    }

    disconnectObserver()
    restoreConvertedContent()

    currentTarget = normalizedTarget
    converter = null
    enabled = true
    setHtmlLang(currentTarget)
    void loadOpenCCModule()
        .then(OpenCC => {
            if (token !== modeToken || !enabled || currentTarget !== normalizedTarget) return

            const nextRoot = getRootElement()
            if (!nextRoot) return

            converter = OpenCC.Converter({ from: 'cn', to: currentTarget })
            convertTree(nextRoot)
            observeMutations(nextRoot)
        })
        .catch(() => {
            if (token !== modeToken) return
            enabled = false
            currentTarget = ''
            converter = null
            restoreHtmlLang()
        })
}

export function applyTraditionalTextByFont(fontName = '', fontLabel = '') {
    setTraditionalTextMode(getTraditionalTextTargetForFont(fontName, fontLabel))
}
