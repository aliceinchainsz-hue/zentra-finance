/** Account-free leaf with an autonomous bounded lifetime, even after owner failure. */
const mode = process.argv[2];
const keepAlive = setInterval(() => {}, 1000);
const selfDeadline = setTimeout(close, 3000);
function close(code = 0) { clearInterval(keepAlive); clearTimeout(selfDeadline); process.exitCode = code; }
process.on('SIGTERM', () => { if (mode !== 'ignore') close(); });
process.stdout.write('MANAGED_LEAF_READY\n');
if (mode === 'natural') setTimeout(close, 30);
if (mode === 'nonzero') setTimeout(() => close(3), 30);
