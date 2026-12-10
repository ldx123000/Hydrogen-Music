// Older versions saved folder labels in settings. Only an unambiguous persisted grant identifies a tree.
export function resolveLegacyMusicFolders(local, grants) {
    const names = { ...local.folderNames }
    const resolve = value => {
        if (!value || value.startsWith('content://')) return value
        const matches = grants.filter(folder => folder.legacyName === value || folder.name === value)
        if (matches.length !== 1) return value
        const { uri, name } = matches[0]
        names[uri] = name
        return uri
    }
    return {
        ...local,
        downloadFolder: resolve(local.downloadFolder),
        localFolder: [...new Set(local.localFolder.map(resolve))],
        folderNames: names,
    }
}

export function scanFolderUris(local, type) {
    return type === 'downloaded' ? (local.downloadFolder ? [local.downloadFolder] : []) : local.localFolder
}
