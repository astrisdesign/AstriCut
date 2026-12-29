import express from 'express';
import path from 'path';

// The operator uses Socket.IO. HTTP only needs to serve the built renderer.
export function localRequest(headers) {
    if (!/^127\.0\.0\.1(?::\d+)?$/.test(headers.host || '')) return false;
    return !headers.origin || headers.origin === 'http://' + headers.host || /^http:\/\/127\.0\.0\.1:(5176|8106)$/.test(headers.origin);
}

export default function benchApp() {
    const app = express();
    app.use((req,res,next) => localRequest(req.headers) ? next() : res.sendStatus(403));
    app.use(express.static(path.join(__dirname,'renderer')));
    app.use((_req, res) => res.sendStatus(404));
    return app;
}
