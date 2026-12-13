import { readFileSync, readdirSync } from 'node:fs';

// This observer belongs only to the short portable HTTP/Chromium harnesses.
// Unrelated processes expose stat relationships, never arguments or environment.
export function portableBrowserObserver() {
    const recorded = new Map();
    function stat(pid) {
        try {
            const text = readFileSync(`/proc/${pid}/stat`, 'utf8');
            const fields = text.slice(text.lastIndexOf(')') + 2).split(' ');
            return { pid: Number(pid), state: fields[0], ppid: Number(fields[1]), startTime: fields[19] };
        } catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return { pid: Number(pid), state: 'ENOENT' }; throw error; }
    }
    function ownedState(expected) {
        if (expected.state === 'PID_REUSED') return expected;
        const current = stat(expected.pid);
        if (current.state === 'ENOENT') return current;
        if (current.startTime !== expected.startTime) return { pid: expected.pid, state: 'PID_REUSED', startTime: current.startTime };
        try { return { ...current, cmdline: readFileSync(`/proc/${expected.pid}/cmdline`).toString().replaceAll('\0', ' ').trim() }; }
        catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') return { pid: expected.pid, state: 'ENOENT' }; throw error; }
    }
    function observe() {
        const all = readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).map(stat);
        const owned = new Set([process.pid]);
        for (const item of all) {
            const previous = recorded.get(item.pid);
            if (previous && previous.state !== 'PID_REUSED' && previous.startTime !== undefined && previous.startTime === item.startTime) owned.add(item.pid);
        }
        let grew;
        do { grew = false; for (const item of all) if (owned.has(item.ppid) && !owned.has(item.pid)) { owned.add(item.pid); grew = true; } } while (grew);
        for (const item of all) if (item.pid !== process.pid && owned.has(item.pid) && !recorded.has(item.pid)) recorded.set(item.pid, ownedState(item));
    }
    const interval = setInterval(observe, 50);
    function snapshot() {
        observe();
        return [...recorded.values()].map(ownedState);
    }
    const live = states => states.filter(item => !['ENOENT', 'Z', 'PID_REUSED'].includes(item.state)).map(item => item.pid);
    return { snapshot, livePids: () => live(snapshot()), finish: () => { clearInterval(interval); const states = snapshot(); return { states, live: live(states), strictAllNumericPidsAbsent: states.every(item => item.state === 'ENOENT') }; } };
}
