// Container entry point: runs Nginx and the stand together and stops the container if
// either dies (so the platform restarts it instead of serving a half-working demo).
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const port = process.env.PORT ?? '8080';
if (!/^\d{2,5}$/.test(port)) throw new Error('PORT must be a number');
writeFileSync('/tmp/nginx.conf', readFileSync('/app/docker/nginx.conf', 'utf8').replaceAll('LISTEN_PORT', port));

const children = [
  spawn('nginx', ['-c', '/tmp/nginx.conf', '-g', 'daemon off;'], { stdio: 'inherit' }),
  spawn(process.execPath, ['/app/src/server/feed/main.ts'], {
    stdio: 'inherit',
    env: { ...process.env, HOST: '127.0.0.1', PORT: '8787' },
  }),
];

let stopping = false;
const stop = (code: number) => {
  if (stopping) return;
  stopping = true;
  // Set the exit code now: once the children exit, Node may end on its own (the timer
  // below is unref'd), and a 0 would tell the platform "clean stop, do not restart".
  process.exitCode = code;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 3000).unref();
};
for (const c of children) c.on('exit', (code) => stop(stopping ? 0 : (code ?? 1) || 1));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => stop(0));
