const LIMIT = 2000, BOOT = 5000, HOMING = 90000, SETTLE = 1000;

// Judges whether the controller's port is stuck, from the bytes that pass and the writes that complete.
// It only reports. Reopening the port resets the controller and can spin the spindle, so that is the operator's choice.
function watch(now = () => performance.now()) {
    let stuck = null, checked = now();
    let writes = 0, writing = 0; // Writes not yet complete, and since when the first of them has waited.
    let polled = null, received = null, chunks = 0; // The first '?' without a reply since, and the last reply.
    let booting = checked + BOOT, homing = null, locked = false; // Times when Grbl does not answer '?'.
    let out = '', back = '';

    function sent(data) {
        const t = now(), before = chunks, text = data.toString('latin1'), poll = text.includes('?');
        if (!writes++) writing = t;
        const reset = text.lastIndexOf('\x18');
        if (reset >= 0) {
            // Repeated resets to a dead port must not keep putting the report off.
            if (t >= booting) booting = t + BOOT;
            homing = null;
            locked = false;
            out = '';
        }
        // Grbl takes real-time bytes and spaces out of a line wherever they are.
        const lines = (out + text.slice(reset + 1).replace(/[?!~ \x80-\xff]/g, '')).split(/[\r\n]/);
        out = lines.pop().slice(0, 256);
        if (lines.some(line => /^\$H/i.test(line))) homing = t;
        return () => {
            writes--;
            writing = now();
            // A reply can overtake the completion of its own write.
            if (poll && chunks === before) polled ??= writing;
        };
    }
    function reply(data) {
        received = now();
        chunks++;
        polled = null;
        const lines = (back + data.toString('latin1')).split('\n');
        back = lines.pop().slice(-256);
        for (const line of lines) {
            if (/^Grbl /.test(line)) {
                booting = 0;
                homing = null;
                locked = false;
            } else if (/^\[MSG:Reset to continue/i.test(line)) {
                locked = true; // After a limit alarm Grbl answers nothing until a reset.
            } else if (/^(ok|error)/.test(line) && homing !== null && received - homing > SETTLE) {
                homing = null; // Sooner, it answers a line from before $H.
            }
        }
    }
    const silent = t => t < booting || locked || (homing !== null && t - Math.max(homing, received) < HOMING);
    function check(queued = 0) {
        const t = now(), gap = t - checked;
        checked = t;
        if (gap > 1000) {
            // The computer slept or this process stalled. Replies may be waiting to be read.
            writing += gap;
            if (polled !== null) polled += gap;
        }
        // A large write takes its time at 11.52 bytes/ms.
        if (writes && t - writing >= LIMIT + queued / 10) stuck = 'write';
        else if (polled !== null && t - polled >= LIMIT && (stuck === 'read' || !silent(t))) stuck = 'read';
        else stuck = null;
        return stuck;
    }
    function status() {
        const t = now(), since = time => time === null ? null : Math.round(t - time);
        return { stuck, writePendingMs: writes ? since(writing) : 0, pollUnansweredMs: polled === null ? 0 : since(polled),
            sinceReceivedMs: since(received) };
    }
    return { sent, reply, check, status };
}
module.exports = watch;
