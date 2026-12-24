import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { portableBrowserObserver } from './support/portable-browser-observer.mjs';

test('Windows tracks descendants by creation time across parent exit and PID reuse', () => {
    const root = process.pid, child = root + 1, leaf = root + 2;
    const start = '13370000000000000';
    let rows = [`${leaf} ${child} ${start}2`, `${child} ${root} ${start}1`, `${root + 3} ${child} ${start}0`];
    const observer = portableBrowserObserver({ platform: 'win32', runSync(exe, args) {
        assert.match(exe, /powershell\.exe$/i);
        assert.match(args.at(-1), /SELECT ProcessId, ParentProcessId, CreationDate FROM Win32_Process/i);
        assert.doesNotMatch(args.at(-1), /CommandLine/i);
        return [`${root} 0 ${start}0`, ...rows].join('\r\n');
    } });
    try {
        assert.deepEqual(new Set(observer.livePids()), new Set([child, leaf]));
        rows = [`${leaf} ${child} ${start}2`];
        assert.deepEqual(observer.livePids(), [leaf]);
        rows.push(`${child} 0 ${start}3`, `${root + 4} ${child} ${start}4`);
        assert.equal(observer.snapshot().find(p => p.pid === child).state, 'PID_REUSED');
        assert.deepEqual(observer.livePids(), [leaf]);
        // A new, genuinely owned child may later receive the same numeric PID.
        rows = [`${child} ${root} ${start}5`];
        const leak = observer.finish();
        assert.deepEqual(leak.live, [child]);
        assert.equal(leak.strictAllNumericPidsAbsent, false);
    } finally {
        rows = [];
        assert.equal(observer.finish().strictAllNumericPidsAbsent, true);
    }
});

test('missing Windows process evidence cannot certify cleanup', () => {
    for (const output of ['', `${process.pid + 1} 0 10`, `${process.pid} 0 10\n${process.pid + 1} ${process.pid} -`]) {
        const observer = portableBrowserObserver({ platform: 'win32', runSync: () => output });
        assert.throws(() => observer.finish(), /process snapshot/i);
    }
});

test('native observer sees a live child and verifies its exit', async () => {
    const observer = portableBrowserObserver();
    let result;
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    const closed = once(child, 'close');
    try {
        await once(child, 'spawn');
        const state = observer.snapshot().find(p => p.pid === child.pid);
        assert.equal(state.ppid, process.pid);
        assert.ok(state.startTime);
        assert.ok(observer.livePids().includes(child.pid));
    } finally {
        child.stdin.end();
        await closed;
        result = observer.finish();
    }
    assert.equal(result.states.find(p => p.pid === child.pid).state, 'ENOENT');
    assert.deepEqual(result.live, []);
    assert.equal(result.strictAllNumericPidsAbsent, true);
});
