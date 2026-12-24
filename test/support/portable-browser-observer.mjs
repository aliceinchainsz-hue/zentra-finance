import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// This observer belongs only to the short portable HTTP/Chromium harnesses.
// Unrelated processes expose stat relationships, never arguments or environment.
export function portableBrowserObserver({ platform = process.platform, runSync = execFileSync } = {}) {
    const { observe, snapshot, stop } = platform === 'win32' ? windowsObserver(runSync) : linuxObserver();
    const interval = setInterval(observe, 50);
    const live = states => states.filter(item => !['ENOENT', 'Z', 'PID_REUSED'].includes(item.state)).map(item => item.pid);
    function finish() {
        clearInterval(interval);
        stop?.();
        const states = snapshot();
        return { states, live: live(states), strictAllNumericPidsAbsent: states.every(item => item.state === 'ENOENT') };
    }
    return { snapshot, livePids: () => live(snapshot()), finish };
}

function linuxObserver() {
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
    function snapshot() {
        observe();
        return [...recorded.values()].map(ownedState);
    }
    return { observe, snapshot };
}

// A Windows parent ID can outlive its process. Compare exact UTC file times
// before following an edge, and remember descendants independently of parents.
function windowsObserver(runSync) {
    const exe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const args = ['-NoProfile', '-NonInteractive', '-Command', `
        $ErrorActionPreference = 'Stop'
        Get-CimInstance -Query 'SELECT ProcessId, ParentProcessId, CreationDate FROM Win32_Process' | ForEach-Object {
            if ($_.ProcessId -ne $PID) {
                $start = if ($null -eq $_.CreationDate) { '-' } else { $_.CreationDate.ToFileTimeUtc() }
                '{0} {1} {2}' -f $_.ProcessId, $_.ParentProcessId, $start
            }
        }`];
    const options = { windowsHide: true, encoding: 'utf8', timeout: 5000 };
    const recorded = new Map();
    const invalid = () => new Error('Incomplete Windows process snapshot');
    function capture(output, probePid) {
        const current = new Map();
        for (const line of output.trim().split(/\r?\n/)) {
            const match = /^(\d+) (\d+) (\d+|-)$/.exec(line);
            if (!match || current.has(Number(match[1]))) throw invalid();
            const pid = Number(match[1]);
            if (pid !== probePid) current.set(pid, { pid, ppid: Number(match[2]), startTime: match[3], state: 'RUNNING' });
        }
        if (!current.has(process.pid) || current.get(process.pid).startTime === '-') throw invalid();
        const owned = new Set([process.pid]);
        for (const previous of recorded.values()) {
            const item = current.get(previous.pid);
            if (item?.startTime === '-') throw invalid();
            if (item?.startTime === previous.startTime) owned.add(item.pid);
        }
        let grew;
        do {
            grew = false;
            for (const item of current.values()) {
                if (!owned.has(item.ppid) || owned.has(item.pid)) continue;
                if (item.startTime === '-') throw invalid();
                if (BigInt(item.startTime) < BigInt(current.get(item.ppid).startTime)) continue;
                owned.add(item.pid);
                recorded.set(item.pid + ':' + item.startTime, item);
                grew = true;
            }
        } while (grew);
        return [...recorded.values()].map(({ pid, startTime }) => {
            const item = current.get(pid);
            if (!item) return { pid, state: 'ENOENT' };
            return item.startTime === startTime ? item : { pid, state: 'PID_REUSED', startTime: item.startTime };
        });
    }
    // Never block the browser event loop on periodic PowerShell startup. Only
    // explicit snapshots need a synchronous, fresh view, excluding our own probes.
    let pending, failure;
    function observe() {
        if (pending || failure) return;
        pending = execFile(exe, args, options, (error, output) => {
            if (!pending) return;
            pending = undefined;
            if (error) { failure = invalid(); return; }
            try { capture(output); } catch (err) { failure = err; }
        });
    }
    function snapshot() {
        if (failure) throw failure;
        return capture(runSync(exe, args, options), pending?.pid);
    }
    function stop() {
        pending?.kill();
        pending = undefined;
    }
    return { observe, snapshot, stop };
}
