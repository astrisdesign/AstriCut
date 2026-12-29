const { app, BrowserWindow } = require('electron');
const { once } = require('node:events');
const path = require('node:path');

app.setName('AstriCut');
const port = Number(process.env.ASTRICUT_PORT) || 5176;
const url = 'http://127.0.0.1:' + port;
app.setPath('userData', process.env.ASTRICUT_TEST_PROFILE || path.join(app.getPath('appData'), app.isPackaged ? 'AstriCut Desktop' : 'AstriCut'));
process.env.ASTRICUT_CONFIG_DIR ||= path.join(app.getPath('userData'), 'config');
if (!app.requestSingleInstanceLock()) {
    console.log('AstriCut instance already owns this profile.');
    app.quit();
} else {
    let win;
    app.on('second-instance', () => {
        if (!win) return;
        if (win.isMinimized()) win.restore();
        win.focus();
    });
    app.whenReady().then(async () => {
        if (app.isPackaged) {
            const { simulator } = await import('./grbl.mjs');
            const test = process.env.ASTRICUT_TEST_PROFILE && process.env.ASTRICUT_SIM_CASE;
            const options = test ? JSON.parse(test) : {};
            if (test) {
                const sensorFile = path.join(app.getPath('userData'), 'sensor.json');
                options.sensor = new Proxy({}, {
                    get: (_, key) => JSON.parse(require('node:fs').readFileSync(sensorFile, 'utf8'))[key],
                });
            }
            const sim = simulator({ ...options, record: !!test });
            await once(sim.server, 'listening');
            const start = require('./server-cli.js');
            const startApi = () => start({
                host: '127.0.0.1', port, backlog: 511, mount: [],
                config: path.join(app.getPath('userData'), 'controller.json'),
            });
            let api = await startApi();
            if (test) global.astricutTest = {
                trace: sim.trace,
                stopApi: () => api.stop(),
                startApi: async () => { api = await startApi(); },
            };
        }
        win = new BrowserWindow({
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
        win.webContents.on('will-navigate', (event, target) => {
            if (new URL(target).origin !== url)
                event.preventDefault();
        });
        await win.loadURL(url);
        console.log(
            'AstriCut window loaded. Profile:',
            app.getPath('userData'),
        );
    }).catch((error) => {
        console.error('AstriCut startup failed:', error);
        if (!process.env.ASTRICUT_TEST_PROFILE)
            require('electron').dialog.showErrorBox('AstriCut startup failed', error.message);
        app.exit(1);
    });
    // The server gets time to stop a spindle that is still on.
    app.on('window-all-closed', () => setTimeout(() => app.quit(), 600));
}
