import assert from 'node:assert/strict';

// The built-in gateway: one address for the app, the API and its WebSockets.
const base = process.env.WEB_SMOKE_URL || 'http://127.0.0.1:19400';

const config = async (headers) => {
  const response = await fetch(base + '/config', { headers });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/json/);
  return response.json();
};
const { ip } = await config();
assert.ok(ip);

// A visitor cannot choose the address the server sees.
for (const name of ['X-Forwarded-For', 'CF-Connecting-IP', 'X-Real-IP'])
  assert.equal((await config({ [name]: '203.0.113.9' })).ip, ip, name);

// The server answers these itself. The app's HTML would mean a wrong route.
for (const route of [
  '/client/v1/not-a-real-route',
  '/agent/v1/not-a-real-route',
]) {
  const response = await fetch(base + route);
  assert.ok(response.status >= 400 && response.status < 500, route);
  assert.doesNotMatch(await response.text(), /<title>/);
}
// The server refuses an unknown socket only after the connection is upgraded.
const socket = new WebSocket(
  base.replace(/^http/, 'ws') + '/client/v1/sockets/not-a-real-socket'
);
const code = await new Promise((resolve, reject) => {
  setTimeout(() => reject(Error('The WebSocket did not answer.')), 10000);
  socket.onclose = (event) => resolve(event.code);
});
assert.equal(code, 1008);
console.log(
  JSON.stringify({
    config: 200,
    address: 'verified',
    api: 'routed',
    socket: code,
  })
);
process.exit();
