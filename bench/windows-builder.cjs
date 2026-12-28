module.exports = {
    appId: 'com.astrisdesign.astricut',
    productName: 'AstriCut',
    electronVersion: '38.8.6',
    asar: false,
    extraMetadata: { main: 'window.cjs' },
    directories: { output: 'desktop-dist' },
    files: [
        'package.json',
        { from: 'output', to: '.', filter: ['server-cli.js', 'renderer/**/*', 'i18n/**/*', 'views/**/*', 'server/**/*'] },
        { from: 'bench', to: '.', filter: ['grbl.mjs', 'window.cjs'] },
        'LICENSE', 'COPYING', 'THIRD-PARTY-NOTICES',
    ],
    win: { target: 'dir' },
};
