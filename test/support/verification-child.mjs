/** Harmless owned lifecycle fixture: no imports, files, accounts, DB or service. */
const mode = process.argv[2];
if (mode === 'natural') process.exitCode = 0;
else if (mode === 'nonzero') process.exitCode = 3;
else {
  const timer = setInterval(() => {}, 1000);
  process.on('SIGTERM', () => {
    if (mode === 'ignore') return;
    clearInterval(timer); process.exitCode = 0;
  });
  process.stdout.write('OWNED_CHILD_READY\n');
}
