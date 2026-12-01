import { test } from "node:test";
import assert from "node:assert/strict";
import { isSupportedNode } from "../src/index.ts";

test("Node version is supported", () => {
  assert.ok(isSupportedNode(), `Node ${process.versions.node} is too old`);
});

test("version comparison", () => {
  assert.equal(isSupportedNode("22.12.0"), false);
  assert.equal(isSupportedNode("22.13.0"), true);
  assert.equal(isSupportedNode("24.1.0"), true);
  assert.equal(isSupportedNode("21.9.0"), false);
});

test("node:sqlite is available", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  const row = db.prepare("SELECT 1 AS ok").get() as { ok: number };
  assert.equal(row.ok, 1);
  db.close();
});

test("node:crypto has AES-256-GCM and HMAC", async () => {
  const { getCiphers, createHmac } = await import("node:crypto");
  assert.ok(getCiphers().includes("aes-256-gcm"));
  assert.equal(createHmac("sha256", "k").update("v").digest().length, 32);
});
