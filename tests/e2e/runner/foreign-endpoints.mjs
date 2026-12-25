// Endpoints of a foreign origin that count who comes by. Contacts are counted on the
// socket, before any protocol: a blocked request whose connection was still opened is a
// contact.
import assert from 'node:assert/strict';
import dgram from 'node:dgram';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

const open = [];

/** An endpoint that only this channel knows. */
export async function listenFor(channel) {
  const endpoint = { contacts: 0, requests: 0 };
  if (channel === 'webRtcStun') {
    // ICE does not send from a routable interface to loopback.
    const address = Object.values(networkInterfaces()).flat()
      .find((entry) => entry.family === 'IPv4' && !entry.internal)?.address;
    assert.ok(address, 'the WebRTC channel needs a non-loopback IPv4 interface');
    const socket = dgram.createSocket('udp4');
    socket.on('message', () => { endpoint.contacts += 1; endpoint.requests += 1; });
    await new Promise((resolve) => { socket.bind(0, address, resolve); });
    open.push(socket);
    endpoint.url = `http://${address}:${socket.address().port}/`;
    return endpoint;
  }
  const server = net.createServer((socket) => {
    endpoint.contacts += 1;
    socket.on('error', () => {});
    socket.once('data', () => {
      endpoint.requests += 1;
      socket.end('HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok');
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  open.push(server);
  endpoint.url = `http://127.0.0.1:${server.address().port}/`;
  return endpoint;
}

export function closeEndpoints() {
  for (const endpoint of open.splice(0)) endpoint.close();
}
