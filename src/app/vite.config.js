import { defineConfig } from 'vite';

const port = Number(process.env.ASTRICUT_PORT) || 5176;
const api = 'http://127.0.0.1:' + (Number(process.env.ASTRICUT_API_PORT) || 8106);

export default defineConfig({
    publicDir: '../../output/public',
    server: {
        host: '127.0.0.1',
        port,
        strictPort: true,
        proxy: {
            '/socket.io': { target: api, ws: true },
            '/api': api,
        },
    },
});
