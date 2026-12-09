const net = require('node:net');
const { appendFileSync } = require('node:fs');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (typeof options === 'string' || typeof options?.path === 'string') return connect.apply(this, args);
  appendFileSync(process.env.FIXTURE_EVENTS, '{"kind":"network-attempt"}\n');
  throw new Error('Network connections are forbidden in the host fixture');
};
