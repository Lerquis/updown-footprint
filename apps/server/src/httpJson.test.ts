import assert from "node:assert/strict";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { encodeJson } from "./httpJson.js";

const big = JSON.stringify({ markets: Array.from({ length: 500 }, (_, i) => ({ slug: `btc-updown-5m-${1700000000 + i * 300}`, result: "up", net: 0.5 })) });

test("encodeJson: con gzip aceptado y cuerpo grande comprime y el contenido es identico", () => {
  const r = encodeJson("gzip, deflate, br", big);
  assert.equal(r.headers["content-encoding"], "gzip");
  assert.ok(Buffer.isBuffer(r.payload));
  assert.ok((r.payload as Buffer).length < big.length / 5, `solo ${(r.payload as Buffer).length} de ${big.length}`);
  assert.equal(r.headers["content-length"], (r.payload as Buffer).length);
  assert.equal(gunzipSync(r.payload as Buffer).toString(), big);
  assert.equal(r.headers.vary, "Accept-Encoding");
});

test("encodeJson: sin gzip en Accept-Encoding, o con cuerpo pequeno, va tal cual", () => {
  for (const ae of [undefined, "", "br", "identity"]) {
    const r = encodeJson(ae, big);
    assert.equal(r.headers["content-encoding"], undefined);
    assert.equal(r.payload, big);
  }
  const small = encodeJson("gzip", '{"ok":true}');
  assert.equal(small.headers["content-encoding"], undefined);
  assert.equal(small.payload, '{"ok":true}');
  assert.equal(small.headers["content-type"], "application/json");
});
