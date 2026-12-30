module.exports = {
    appId: 'com.astrisdesign.astricut',
    productName: 'AstriCut',
    electronVersion: '38.8.6',
    asar: false,
    // Ship the Node-API binaries the packages include. electron-builder does not recognize
    // serialport's file name and would compile it, which needs Python and Visual Studio.
    npmRebuild: false,
    extraMetadata: { main: 'window.cjs' },
    directories: { output: 'desktop-dist' },
    files: [
        'package.json',
        { from: 'output', to: '.', filter: ['server-cli.js', 'config/**/*', 'renderer/**/*', 'i18n/**/*', 'views/**/*', 'server/**/*'] },
        { from: 'bench', to: '.', filter: ['window.cjs'] },
        { from: 'emulator', to: 'emulator', filter: ['grblsim.js', 'simulator.mjs'] },
        'LICENSE', 'COPYING', 'THIRD-PARTY-NOTICES',
        // Source maps are a third of the files and are never read at run time.
        '!**/*.map',
    ],
    win: { target: 'dir', icon: 'bench/icon.png' },
};
