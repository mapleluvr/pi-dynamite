import { once } from "node:events";

// The Windows dynamic TCP range can start at 1024. Fetch's bad-port list
// applies even on loopback. Reject an unusable allocation before sharing it.
const blocked = new Set([1719,1720,1723,2049,3659,4045,4190,5060,5061,6000,6566,6665,6666,6667,6668,6669,6679,6697,10080]);
export async function listenHttp(server) {
  for (let i = 0; i < 16; i++) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const { port } = server.address();
    if (port >= 1024 && !blocked.has(port)) return;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error("No fetch-compatible loopback port after 16 allocations");
}
