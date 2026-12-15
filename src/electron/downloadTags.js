async function writeMp3DownloadTags(audioPath, patch) {
  const { parseFile, updateFile } = await import('music-metadata')
  const { common, format } = await parseFile(audioPath)
  if (patch.picture) {
    const otherPictures = (common.picture || []).filter(picture => picture.type !== 'Cover (front)')
    patch = { ...patch, picture: [...patch.picture, ...otherPictures] }
  }
  const legacy = format.tagTypes.some(type => ['ID3v1', 'ID3v2.2', 'ID3v2.3'].includes(type))
  if (legacy) {
    // Migrate parsed fields to ID3v2.4 without keeping a stale ID3v1 footer.
    return updateFile(audioPath, { ...common, ...patch }, { replaceId3: true })
  }
  return updateFile(audioPath, patch)
}

module.exports = { writeMp3DownloadTags }
