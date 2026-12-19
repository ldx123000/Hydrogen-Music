const path = require('node:path')

module.exports = async function getNcmApiModuleDefs(enhancedApi) {
    if (!enhancedApi || typeof enhancedApi.getModulesDefinitions !== 'function') return undefined

    const moduleRoot = path.join(path.dirname(require.resolve('@neteasecloudmusicapienhanced/api')), 'module')
    const moduleDefs = await enhancedApi.getModulesDefinitions(moduleRoot, {
        'daily_signin.js': '/daily_signin',
        'fm_trash.js': '/fm_trash',
        'personal_fm.js': '/personal_fm',
    })

    return moduleDefs.map(moduleDef => {
        if (moduleDef && moduleDef.identifier === 'cloud') {
            return {
                ...moduleDef,
                route: '/cloud',
                module: (query, request) => require('./ncmCloudUpload.cjs')(query, request),
            }
        }
        return moduleDef
    })
}
