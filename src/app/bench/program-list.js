// Keep the scroll range of the whole file, but mount only the visible lines.
export function programList(list, select) {
    const rowHeight = 24;
    const body = document.createElement('div');
    list.append(body);
    let lines = [], selected = -1, live = -1;
    // Map the browser's finite scroll range to the full file, even past Chromium's height limit.
    function ratio() {
        const range = body.offsetHeight - list.clientHeight;
        return range > 0 ? (lines.length * rowHeight - list.clientHeight) / range : 1;
    }
    function draw() {
        if (!list.clientHeight) return;
        const offset = list.scrollTop * ratio();
        const first = Math.floor(offset / rowHeight);
        const shift = list.scrollTop - offset;
        const end = Math.min(lines.length, first + Math.ceil(list.clientHeight / rowHeight) + 2);
        const rows = document.createDocumentFragment();
        list.removeAttribute('aria-activedescendant');
        for (let i = first; i < end; i++) {
            const row = document.createElement('div');
            row.id = 'line-' + i;
            row.role = 'option';
            row.dataset.index = i;
            row.ariaSelected = String(i === selected);
            row.setAttribute('aria-posinset', i + 1);
            row.setAttribute('aria-setsize', lines.length);
            if (i === selected) list.setAttribute('aria-activedescendant', row.id);
            row.style.top = shift + i * rowHeight + 'px';
            row.style.height = rowHeight + 'px';
            if (i === live) row.className = 'live';
            const number = String(i + 1).padStart(String(lines.length).length, ' ');
            row.textContent = (i === live ? '▸ ' : '  ') + number + '  │  ' + lines[i];
            rows.append(row);
        }
        body.replaceChildren(rows);
    }
    function follow() {
        if (selected < 0 && live >= 0) list.scrollTop = (live * rowHeight - list.clientHeight / 2) / ratio();
        draw();
    }
    function choose(index) {
        selected = index;
        const top = index * rowHeight, scale = ratio();
        if (top < list.scrollTop * scale) list.scrollTop = top / scale;
        else if (top + rowHeight > list.scrollTop * scale + list.clientHeight)
            list.scrollTop = (top + rowHeight - list.clientHeight) / scale;
        draw();
        select(index);
    }
    list.onscroll = draw;
    list.onclick = e => {
        if (e.target.role === 'option') choose(Number(e.target.dataset.index));
    };
    list.onkeydown = e => {
        if (e.ctrlKey || e.altKey || e.metaKey || !lines.length) return;
        const page = Math.max(1, Math.floor(list.clientHeight / rowHeight) - 1);
        const next = { ArrowUp: selected - 1, ArrowDown: selected + 1, Home: 0,
            End: lines.length - 1, PageDown: selected + page, PageUp: selected - page }[e.key];
        if (!Number.isInteger(next)) return;
        e.preventDefault();
        choose(Math.max(0, Math.min(lines.length - 1, next)));
    };
    new ResizeObserver(follow).observe(list);
    return {
        load(source) {
            lines = source;
            selected = live = -1;
            body.style.height = Math.min(30000000, lines.length * rowHeight) + 'px';
            body.replaceChildren();
            list.removeAttribute('aria-activedescendant');
            list.scrollTop = list.scrollLeft = 0;
            draw();
        },
        mark(index) {
            if (index === live) return;
            live = index;
            follow();
        },
        follow() { choose(-1); follow(); },
    };
}
