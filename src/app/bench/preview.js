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
            { mm: new Float64Array(data.points), vertex: new Uint32Array(data.pointVertices) },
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

// A press that moves further than this, in pixels, is a drag. A click selects a vertex this near.
const DRAG = 4, REACH = 8;
// onSelect gets the program's [x, y, z] of the selected vertex in millimetres, or null.
export function viewer(canvas, onSelect) {
    const ctx = canvas.getContext('2d');
    const views = {
        Iso: [-0.65, 0.54],
        Top: [0, Math.PI / 2],
        Front: [0, 0],
        Right: [-Math.PI / 2, 0],
    };
    let vertices,
        rapids, cuts,
        frames,
        points,
        selected = -1,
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
        drag,
        waiting = false;
    function fit(view) {
        if (views[view]) [yaw, pitch] = views[view];
        scale = 1;
        dx = dy = 0;
        paint();
    }
    let frame;
    function schedulePaint() {
        frame ??= requestAnimationFrame(paint);
    }
    const view = () => [yaw, pitch, dx, dy];
    function projection([yaw, pitch, dx, dy] = view()) {
        const w = canvas.clientWidth,
            h = canvas.clientHeight;
        const s = (Math.min(w, h) * 0.41 * scale) / radius;
        const [cy, sy, cp, sp] = [Math.cos(yaw), Math.sin(yaw), Math.cos(pitch), Math.sin(pitch)];
        function project(x, y, z) {
            const across = x * cy - y * sy;
            const away = x * sy + y * cy;
            return [
                w / 2 + dx + s * across,
                h / 2 + dy - s * (away * sp + z * cp),
            ];
        }
        function point(i) {
            return project(
                vertices[i] - center[0],
                vertices[i + 1] - center[1],
                vertices[i + 2] - center[2],
            );
        }
        // Grows toward the viewer.
        function depth(i) {
            return vertices[i + 2] * sp - (vertices[i] * sy + vertices[i + 1] * cy) * cp;
        }
        return { s, project, point, depth };
    }
    // The programmed vertex nearest to a screen position, or -1. Of those drawn on the same spot, the front one.
    function pick(x, y, from) {
        if (!vertices) return -1;
        const { point, depth } = projection(from);
        const { vertex } = points;
        let found = -1, least = REACH ** 2, spot;
        for (let n = 0; n < vertex.length; n++) {
            const at = point(3 * vertex[n]);
            const distance = (at[0] - x) ** 2 + (at[1] - y) ** 2;
            if (distance < least) [found, least, spot] = [n, distance, at];
        }
        if (found < 0) return -1;
        let front = depth(3 * vertex[found]);
        for (let n = 0; n < vertex.length; n++) {
            const at = point(3 * vertex[n]);
            if (Math.abs(at[0] - spot[0]) > 1 || Math.abs(at[1] - spot[1]) > 1) continue;
            const near = depth(3 * vertex[n]);
            // Ignore differences that are only Float32 rounding.
            if (near > front + radius * 1e-6) [found, front] = [n, near];
        }
        return found;
    }
    function select(n) {
        if (n === selected) return;
        selected = n;
        onSelect?.(n < 0 ? null : Array.from(points.mm.subarray(3 * n, 3 * n + 3)));
        schedulePaint();
    }
    function paint() {
        cancelAnimationFrame(frame);
        frame = undefined;
        const w = canvas.clientWidth,
            h = canvas.clientHeight;
        const dpi = window.devicePixelRatio || 1;
        const width = Math.round(w * dpi), height = Math.round(h * dpi);
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, width, height);
        ctx.scale(dpi, dpi);
        if (!vertices) return;
        const { s, project, point } = projection();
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
            // Moves that continue each other are one line, without the points closer than half a pixel.
            // Short pieces are stroked separately: one very long path is slow to draw.
            let last = -1, x = 0, y = 0, skipped = null, points = 0;
            const end = () => { if (skipped) ctx.lineTo(...skipped); skipped = null; };
            const segments = rapid ? rapids : cuts;
            for (const i of segments) {
                if (cut && i >= done) break;
                if (!rapid && !cut && i < done) continue;
                const joined = last === i - 3 && vertices[i] === vertices[last] &&
                    vertices[i + 1] === vertices[last + 1] && vertices[i + 2] === vertices[last + 2];
                if (!joined || points > 500) {
                    end();
                    if (points > 500) { ctx.stroke(); ctx.beginPath(); points = 0; }
                    [x, y] = point(i);
                    ctx.moveTo(x, y);
                }
                last = i + 3;
                const to = point(last);
                if (Math.abs(to[0] - x) < 0.5 && Math.abs(to[1] - y) < 0.5) { skipped = to; continue; }
                [x, y] = to;
                ctx.lineTo(x, y);
                skipped = null;
                points++;
            }
            end();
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
        if (selected >= 0) {
            ctx.beginPath();
            ctx.arc(...point(3 * points.vertex[selected]), 5, 0, 2 * Math.PI);
            ctx.fillStyle = '#fff';
            ctx.strokeStyle = '#1c2225';
            ctx.lineWidth = 2;
            ctx.stroke();
            ctx.fill();
        }
    }
    canvas.onpointerdown = (e) => {
        canvas.setPointerCapture(e.pointerId);
        drag = {
            x: e.clientX,
            y: e.clientY,
            pan: e.shiftKey || e.button !== 0,
        };
        // The view turns from the first pixel, so a click is matched with what was under it when pressed.
        if (!drag.pan) drag.click = { id: e.pointerId, x: e.clientX, y: e.clientY, view: view() };
    };
    canvas.oncontextmenu = (e) => e.preventDefault();
    canvas.onpointermove = (e) => {
        if (!drag) return;
        const x = e.clientX - drag.x,
            y = e.clientY - drag.y;
        drag.x = e.clientX;
        drag.y = e.clientY;
        if (drag.click && Math.hypot(drag.x - drag.click.x, drag.y - drag.click.y) > DRAG) drag.click = null;
        if (drag.pan) {
            dx += x;
            dy += y;
        } else {
            yaw += x * 0.008;
            pitch = Math.max(-1.57, Math.min(1.57, pitch + y * 0.008));
        }
        schedulePaint();
    };
    canvas.onpointerup = (e) => {
        const click = drag?.click;
        if (click?.id !== e.pointerId) return;
        const box = canvas.getBoundingClientRect();
        select(pick(click.x - box.left, click.y - box.top, click.view));
    };
    canvas.onlostpointercapture = () => {
        drag = null;
    };
    canvas.addEventListener(
        'wheel',
        (e) => {
            e.preventDefault();
            if (drag) drag.click = null;
            scale = Math.max(
                0.05,
                Math.min(100, scale * Math.exp(-e.deltaY * 0.001)),
            );
            schedulePaint();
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
        // A long program takes a while to draw. Leave four times as long free for the rest of the page.
        progress(lines) {
            if (lines === doneLines) return;
            doneLines = lines;
            if (!lines) return paint();
            if (waiting) return;
            waiting = true;
            const begun = performance.now();
            paint();
            const drawn = lines;
            // The second frame starts after the first one has been drawn.
            requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(() => {
                waiting = false;
                const latest = doneLines;
                if (latest === drawn) return;
                doneLines = drawn;
                this.progress(latest);
            }, Math.max(100, 4 * (performance.now() - begun)))));
        },
        clear() {
            select(-1);
            vertices = rapids = cuts = frames = null;
            doneLines = 0;
            paint();
        },
        load(v, c, f, p) {
            select(-1);
            vertices = v;
            points = p;
            rapids = [];
            cuts = [];
            for (let i = 0; i < v.length; i += 6)
                (c[(i / 3) * 4 + 3] < 0.9 ? rapids : cuts).push(i);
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
