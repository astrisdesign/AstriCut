import { defineConfig } from 'vite';

export default defineConfig({
    publicDir: '../../output/public',
    server: {
        host: '127.0.0.1',
        port: 5176,
        strictPort: true,
        proxy: {
            '/socket.io': { target: 'http://127.0.0.1:8106', ws: true },
            '/api': 'http://127.0.0.1:8106',
        },
    },
});
