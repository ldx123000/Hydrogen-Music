const NODE_MODULE_PRUNE_DIRS = [
  'test',
  'tests',
  '__tests__',
  'example',
  'examples',
  'benchmark',
  'benchmarks',
  'docs',
  'doc',
  'coverage',
  'testdata',
  '.vscode',
  '.yarn',
];

const fs = require('fs');
const path = require('path');

const NODE_MODULE_PRUNE_FILE_PATTERNS = [
  'README',
  'README.*',
  'readme',
  'readme.*',
  'CHANGELOG',
  'CHANGELOG.*',
  'ChangeLog',
  'ChangeLog.*',
  'changelog',
  'changelog.*',
  'HISTORY',
  'HISTORY.*',
  'History',
  'History.*',
  '*.test.js',
  '*.test.ts',
  '*.spec.js',
  '*.spec.ts',
  '*.test-d.ts',
  '*.d.cts',
  '*.d.mts',
  '*.flow',
  '*.ts',
  'demo.*',
  'Dockerfile',
  'docker-compose.*',
  '.dockerignore',
  '.editorconfig',
  '.prettierignore',
  '.prettierrc',
  '.prettierrc.*',
  '.swcrc',
  'jest.config.*',
  'webpack.config.*',
  'tsconfig.*',
  'env-example',
];

function detectRequestedTargets(argv) {
  const args = new Set(argv);
  return {
    mac: args.has('--mac') || args.has('-m'),
    win: args.has('--win') || args.has('--windows') || args.has('-w'),
    linux: args.has('--linux') || args.has('-l'),
  };
}

function shouldExcludeLinuxOnlyDependencies() {
  const requestedTargets = detectRequestedTargets(process.argv);
  if (requestedTargets.linux) return false;
  if (requestedTargets.mac || requestedTargets.win) return true;
  return process.platform !== 'linux';
}

const BASE_FILE_PATTERNS = [
  'background.js',
  'dist/**/*',
  'src/assets/icon/**/*',
  'src/electron/**/*',
  'src/shared/cookies.mjs',
  'src/shared/logSanitizer.mjs',
  'src/shared/lrc.mjs',
  'src/shared/asfLyrics.mjs',
  'src/shared/mp4Lyrics.mjs',
  'src/shared/embeddedLyrics.mjs',
  'src/shared/downloadLyrics.mjs',
  'src/shared/ncmApiModules.cjs',
  'src/shared/ncmCloudUpload.cjs',
  'src/shared/settingsDefaults.json',
  'src/shared/settingsSchema.mjs',
  '!**/.DS_Store',
  '!**/node_modules',
  '!release{,/**/*}',
  '!dist-ssr{,/**/*}',
  '!img{,/**/*}',
  '!src/assets/fonts{,/**/*}',
  '!**/node_modules/**/*.d.ts',
  '!**/node_modules/**/*.map',
  '!**/node_modules/@neteasecloudmusicapienhanced/api/public{,/**/*}',
  '!**/node_modules/@neteasecloudmusicapienhanced/api/data/china_ip_ranges.txt',
  '!**/node_modules/@neteasecloudmusicapienhanced/api/data/deviceid.txt',
  '!**/node_modules/@neteasecloudmusicapienhanced/api/node_modules/xml2js/lib/xml2js.bc.js',
  '!**/node_modules/axios/dist/axios.js',
  '!**/node_modules/axios/dist/axios.min.js',
  '!**/node_modules/axios/dist/browser',
  '!**/node_modules/axios/dist/browser/**/*',
  '!**/node_modules/axios/dist/esm',
  '!**/node_modules/axios/dist/esm/**/*',
  '!**/node_modules/node-forge/dist',
  '!**/node_modules/node-forge/dist/**/*',
  '!**/node_modules/pngjs/browser.js',
  '!**/node_modules/source-map/dist',
  '!**/node_modules/source-map/dist/**/*',
  '!**/node_modules/node-gyp',
  '!**/node_modules/node-gyp/**/*',
  ...NODE_MODULE_PRUNE_DIRS.flatMap((name) => [
    `!**/node_modules/**/${name}`,
    `!**/node_modules/**/${name}/**`,
  ]),
  ...NODE_MODULE_PRUNE_FILE_PATTERNS.map((pattern) => `!**/node_modules/**/${pattern}`),
];

const LINUX_ONLY_DEPENDENCY_EXCLUDES = [
  '!**/node_modules/mpris-service',
  '!**/node_modules/mpris-service/**/*',
  '!**/node_modules/abstract-socket',
  '!**/node_modules/abstract-socket/**/*',
  '!**/node_modules/bindings',
  '!**/node_modules/bindings/**/*',
  '!**/node_modules/file-uri-to-path',
  '!**/node_modules/file-uri-to-path/**/*',
  '!**/node_modules/nan',
  '!**/node_modules/nan/**/*',
  '!**/node_modules/usocket',
  '!**/node_modules/usocket/**/*',
];

const KEEP_NODE_MODULE_FILE = /(^|\/)(LICENSE(?:\.[^/]+)?|LICENCE(?:\.[^/]+)?|NOTICE(?:\.[^/]+)?|THIRD-PARTY-NOTICES(?:\.[^/]+)?)$/i;
const MPV_RESOURCE_ROOT = path.resolve(__dirname, 'resources', 'mpv');

function getMpvExtraResourcesForPlatform(platform) {
  if (!fs.existsSync(MPV_RESOURCE_ROOT)) return [];

  const target = `${platform}-\${arch}`;
  const hasPlatformDir = fs.readdirSync(MPV_RESOURCE_ROOT, { withFileTypes: true })
    .some((entry) => entry.isDirectory() && (entry.name === platform || entry.name.startsWith(`${platform}-`)));
  if (!hasPlatformDir) return [];

  return [{
    from: path.join(MPV_RESOURCE_ROOT, target),
    to: path.posix.join('mpv', target),
  }];
}

function getFfmpegExtraResourcesForPlatform(platform) {
  const target = `${platform}-\${arch}`;
  return [{
    from: path.join(__dirname, 'resources', 'ffmpeg', target),
    to: path.posix.join('ffmpeg', target),
  }];
}

module.exports = {
  productName: 'Hydrogen Music',
  appId: 'com.hydrogenmusic.app',
  asar: true,
  compression: 'maximum',
  // Electron locale naming differs across platforms, so keep both macOS and Windows/Linux variants.
  electronLanguages: ['en', 'en-US', 'zh_CN', 'zh_TW', 'zh-CN', 'zh-TW'],
  directories: {
    output: 'release/${version}',
  },
  files: [
    ...BASE_FILE_PATTERNS,
    ...(shouldExcludeLinuxOnlyDependencies() ? LINUX_ONLY_DEPENDENCY_EXCLUDES : []),
  ],
  onNodeModuleFile: (filePath) => {
    const normalizedPath = filePath.replace(/\\/g, '/');
    return KEEP_NODE_MODULE_FILE.test(normalizedPath);
  },
  afterSign: require('./scripts/packaging/compress-mac.cjs').afterSign,
  nsis: {
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    include: path.join(__dirname, 'scripts', 'packaging', 'installer.nsh'),
    artifactName: 'Hydrogen.Music.Setup.${version}.${ext}',
  },
  mac: {
    // Keep unsigned releases valid on Apple Silicon; CSC_NAME selects a real signing identity.
    identity: process.env.CSC_NAME || '-',
    category: 'public.app-category.music',
    icon: './src/assets/icon/icon.icns',
    extraResources: [...getMpvExtraResourcesForPlatform('darwin'), ...getFfmpegExtraResourcesForPlatform('darwin')],
    target: ['dmg'],
    artifactName: 'Hydrogen.Music-${version}-${arch}.${ext}',
  },
  win: {
    icon: './src/assets/icon/icon.ico',
    extraResources: [...getMpvExtraResourcesForPlatform('win32'), ...getFfmpegExtraResourcesForPlatform('win32')],
    target: ['nsis', 'portable', 'zip'],
    verifyUpdateCodeSignature: false,
    artifactName: 'Hydrogen.Music.${version}.${ext}',
  },
  linux: {
    category: 'Audio',
    icon: './src/assets/icon/icon.png',
    extraResources: [...getMpvExtraResourcesForPlatform('linux'), ...getFfmpegExtraResourcesForPlatform('linux')],
    target: [
      {
        target: 'AppImage',
        arch: ['x64'],
      },
      {
        target: 'deb',
        arch: ['x64'],
      },
      {
        target: 'rpm',
        arch: ['x64'],
      },
    ],
    artifactName: 'Hydrogen.Music-${version}.${ext}',
  },
  publish: [
    {
      provider: 'github',
      owner: 'ldx123000',
      repo: 'Hydrogen-Music',
      releaseType: 'draft',
    },
  ],
};
