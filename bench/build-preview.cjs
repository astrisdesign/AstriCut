// Bundle the release's original visualization worker, including its browser shims.
const { buildSync } = require('esbuild');
const fs = require('node:fs');
const path = require('node:path');
fs.cpSync('config', 'output/config', { recursive: true });
buildSync({
    entryPoints: ['src/app/src/workers/Visualize.worker.ts'],
    outfile: 'output/public/visualize.js',
    bundle: true,
    platform: 'browser',
    alias: {
        app: path.resolve('src/app/src'),
        events: require.resolve('events/'),
    },
});
