/** Managed-only duplex stdio channel. Payloads carry data, never child signal authority. */
import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
const MAX_FRAME_BYTES = 8192;
const failure = message => Object.assign(new Error(message), { code: 'VERIFICATION_MANAGED_PROTOCOL' });
export function createVerificationChannel(socket) {
  const events = new EventEmitter();
  let pending = Buffer.alloc(0), closed = false, rejected = false;
  function reject(error) {
    if (rejected) return;
    rejected = true;
    try { events.emit('failure', error); } finally { socket.destroy(); }
  }
  socket.on('data', bytes => {
    if (closed || rejected) return;
    pending = Buffer.concat([pending, bytes]);
    let end;
    while ((end = pending.indexOf(10)) !== -1) {
      if (end > MAX_FRAME_BYTES) { reject(failure('Managed channel frame exceeds byte limit')); return; }
      const frame = pending.subarray(0, end); pending = pending.subarray(end + 1);
      try { events.emit('message', JSON.parse(frame.toString('utf8'))); }
      catch (error) { reject(error); return; }
      if (closed || rejected) return;
    }
    if (pending.length > MAX_FRAME_BYTES) reject(failure('Managed channel partial frame exceeds byte limit'));
  });
  socket.on('error', reject);
  socket.on('end', () => {
    if (pending.length) reject(failure('Managed channel ended with partial frame'));
  });
  socket.on('close', () => {
    if (closed) return;
    closed = true; pending = Buffer.alloc(0); events.emit('disconnect');
  });
  return Object.freeze({
    get connected() { return !closed && !rejected && !socket.destroyed && socket.writable; },
    onMessage: listener => { events.on('message', listener); },
    onFailure: listener => { events.on('failure', listener); },
    onDisconnect: listener => { events.on('disconnect', listener); },
    send(value, callback = () => {}) {
      if (closed || rejected || socket.destroyed || !socket.writable) { callback(failure('Managed owner channel disconnected')); return; }
      try {
        const frame = JSON.stringify(value);
        if (typeof frame !== 'string') throw failure('Managed channel value cannot be serialized');
        // Sender cap admits the single 9KB fault fixture; receiver always enforces 8KiB.
        if (Buffer.byteLength(frame) > 16384) throw failure('Managed channel send exceeds byte limit');
        socket.write(frame + '\n', callback);
      } catch (error) { callback(error); }
    },
    disconnect() { socket.destroy(); },
  });
}
export function openVerificationOwnerChannel() {
  return createVerificationChannel(new Socket({ fd: 3, readable: true, writable: true }));
}
