const { app, BrowserWindow } = require('electron');
const path = require('node:path');

app.setName('AstriCut');
app.setPath('userData', path.join(app.getPath('appData'), 'AstriCut'));
if (!app.requestSingleInstanceLock()) {
    console.log('AstriCut instance already owns this profile.');
    app.quit();
} else {
    app.whenReady().then(async () => {
        const win = new BrowserWindow({
            title: 'AstriCut',
            width: 1000,
            height: 720,
            minWidth: 540,
            minHeight: 410,
            backgroundColor: '#1e1e1e',
            autoHideMenuBar: true,
            webPreferences: {
                sandbox: true,
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        win.webContents.on('will-navigate', (event, url) => {
            if (new URL(url).origin !== 'http://127.0.0.1:5176')
                event.preventDefault();
        });
        await win.loadURL('http://127.0.0.1:5176');
        console.log(
            'AstriCut window loaded. Profile:',
            app.getPath('userData'),
        );
    });
    app.on('window-all-closed', () => app.quit());
}
