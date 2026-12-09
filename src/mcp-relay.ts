import { createConnection } from 'node:net';

const path = process.env.PI_ACP_BRIDGE_SOCKET;
const token = process.env.PI_ACP_BRIDGE_TOKEN;
if (!path || !token) process.exit(1);
const socket = createConnection(path);
const finish = (code: number) => {
  socket.destroy();
  process.stdin.destroy();
  process.exitCode = code;
};
socket.once('connect', () => {
  socket.write(`${JSON.stringify({ token })}\n`);
  process.stdin.pipe(socket);
  socket.pipe(process.stdout, { end: false });
});
socket.once('close', () => finish(process.exitCode ? 1 : 0));
socket.once('error', () => finish(1));
process.stdin.on('error', () => finish(1));
process.stdout.on('error', () => finish(1));
