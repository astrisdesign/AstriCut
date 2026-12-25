// The worker returns independent XYZ line segments in millimetres, including tessellated arcs.
let worker;
export function drawPreview(text, ready, fail) {
    worker?.terminate();
    worker = new Worker('/visualize.js');
    worker.onerror = (event) => fail(event.message);
    worker.onmessage = ({ data }) => {
        if (data.type !== 'geometryReady') return;
        if (!data.verticesLen) return fail('No motion to preview.');
        ready(
            new Float32Array(data.vertices),
            new Float32Array(data.colorArrayBuffer),
            data.info.fileModal === 'G20' ? 'in' : 'mm',
            new Uint32Array(data.frames),
        );
    };
    worker.postMessage({
        content: text,
        theme: new Map(),
        needsVisualization: true,
        activeVisualizer: 'primary',
        isSecondary: false,
    });
}

export function viewer(canvas) {
    const ctx = canvas.getContext('2d');
    const views = {
        Iso: [-0.65, 0.54],
        Top: [0, Math.PI / 2],
        Front: [0, 0],
        Right: [-Math.PI / 2, 0],
    };
    let vertices,
        colors,
        frames,
        gridUnit = 1,
        doneLines = 0,
        center,
        floor,
        radius,
        scale,
        yaw,
        pitch,
        dx,
        dy,
        drag;
    function fit(view) {
        if (views[view]) [yaw, pitch] = views[view];
        scale = 1;
        dx = dy = 0;
        paint();
    }
    function paint() {
        const w = canvas.clientWidth,
            h = canvas.clientHeight;
        const dpi = window.devicePixelRatio || 1;
        canvas.width = Math.round(w * dpi);
        canvas.height = Math.round(h * dpi);
        ctx.scale(dpi, dpi);
        if (!vertices) return;
        const s = (Math.min(w, h) * 0.41 * scale) / radius;
        function project(x, y, z) {
            const across = x * Math.cos(yaw) - y * Math.sin(yaw);
            const away = x * Math.sin(yaw) + y * Math.cos(yaw);
            return [
                w / 2 + dx + s * across,
                h / 2 + dy - s * (away * Math.sin(pitch) + z * Math.cos(pitch)),
            ];
        }
        function point(i) {
            return project(
                vertices[i] - center[0],
                vertices[i + 1] - center[1],
                vertices[i + 2] - center[2],
            );
        }
        const step = gridUnit * 10 ** Math.floor(Math.log10(radius / gridUnit));
        const extent = Math.ceil(radius / step) * step;
        ctx.lineWidth = 0.8;
        ctx.strokeStyle = '#344046';
        ctx.beginPath();
        for (let k = -extent; k <= extent + step / 2; k += step) {
            ctx.moveTo(...project(-extent, k, floor));
            ctx.lineTo(...project(extent, k, floor));
            ctx.moveTo(...project(k, -extent, floor));
            ctx.lineTo(...project(k, extent, floor));
        }
        ctx.stroke();
        // frames[n] is the first vertex of source line n; earlier vertices are complete.
        const done = doneLines
            ? 3 * (frames?.[doneLines] ?? vertices.length / 3)
            : 0;
        for (const [rapid, cut, color, width] of [
            [true, false, '#86aeba', 1.3],
            [false, true, '#9c7f6c', 1],
            [false, false, '#ff9a45', 2.6],
        ]) {
            ctx.strokeStyle = color;
            ctx.lineWidth = width;
            ctx.setLineDash(rapid ? [5, 4] : []);
            ctx.beginPath();
            for (let i = 0; i < vertices.length; i += 6) {
                if (colors[(i / 3) * 4 + 3] < 0.9 !== rapid) continue;
                if (!rapid && i < done !== cut) continue;
                ctx.moveTo(...point(i));
                ctx.lineTo(...point(i + 3));
            }
            ctx.stroke();
        }
        ctx.setLineDash([]);
        ctx.font = '12px system-ui';
        for (const [axis, x, y, z, color] of [
            ['X', 1, 0, 0, '#edaaa5'],
            ['Y', 0, 1, 0, '#9dc9a5'],
            ['Z', 0, 0, 1, '#90bbee'],
        ]) {
            const [px, py] = project(x, y, z),
                [ox, oy] = project(0, 0, 0);
            const ax = 46 + ((px - ox) * 26) / s,
                ay = h - 50 + ((py - oy) * 26) / s;
            ctx.strokeStyle = ctx.fillStyle = color;
            ctx.beginPath();
            ctx.moveTo(46, h - 50);
            ctx.lineTo(ax, ay);
            ctx.stroke();
            ctx.fillText(axis, ax + 2, ay - 2);
        }
    }
    canvas.onpointerdown = (e) => {
        canvas.setPointerCapture(e.pointerId);
        drag = {
            x: e.clientX,
            y: e.clientY,
            pan: e.shiftKey || e.button !== 0,
        };
    };
    canvas.oncontextmenu = (e) => e.preventDefault();
    canvas.onpointermove = (e) => {
        if (!drag) return;
        const x = e.clientX - drag.x,
            y = e.clientY - drag.y;
        drag.x = e.clientX;
        drag.y = e.clientY;
        if (drag.pan) {
            dx += x;
            dy += y;
        } else {
            yaw += x * 0.008;
            pitch = Math.max(-1.57, Math.min(1.57, pitch + y * 0.008));
        }
        paint();
    };
    canvas.onlostpointercapture = () => {
        drag = null;
    };
    canvas.addEventListener(
        'wheel',
        (e) => {
            e.preventDefault();
            scale = Math.max(
                0.05,
                Math.min(100, scale * Math.exp(-e.deltaY * 0.001)),
            );
            paint();
        },
        { passive: false },
    );
    new ResizeObserver(paint).observe(canvas);
    fit('Iso');
    return {
        fit,
        grid(mmPerUnit) {
            gridUnit = mmPerUnit;
            paint();
        },
        progress(lines) {
            doneLines = lines;
            paint();
        },
        clear() {
            vertices = null;
            doneLines = 0;
            paint();
        },
        load(v, c, f) {
            vertices = v;
            colors = c;
            frames = f;
            const low = [Infinity, Infinity, Infinity],
                high = low.map(() => -Infinity);
            for (let i = 0; i < v.length; i++) {
                const a = i % 3;
                low[a] = Math.min(low[a], v[i]);
                high[a] = Math.max(high[a], v[i]);
            }
            center = low.map((n, i) => (n + high[i]) / 2);
            const span = high.map((n, i) => n - low[i]);
            floor = low[2] - center[2];
            radius = Math.max(0.01, Math.hypot(...span) / 2);
            fit('Iso');
            return span;
        },
    };
}
