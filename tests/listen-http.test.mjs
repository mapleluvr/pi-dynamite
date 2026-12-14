import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { listenHttp } from "./helpers/listen-http.mjs";

test("a kernel-selected port may be unusable by fetch; choose again before accepting requests", async () => {
  const server = new EventEmitter();
  const ports = [1719, 2049, 6668, 15213];
  let i = 0;
  server.address = () => ({ port: ports[i] });
  server.listen = (port, address) => {
    assert.equal(port, 0);
    assert.equal(address, "127.0.0.1");
    queueMicrotask(() => server.emit("listening"));
  };
  server.close = (callback) => { i++; callback(); };
  await listenHttp(server);
  assert.equal(server.address().port, 15213);
});
