import { test } from "node:test";
import assert from "node:assert/strict";
import * as api from "../src/index.ts";
import type { Provider } from "../src/contracts.ts";
import { seal } from "../src/protected.ts";

const echo: Provider = { complete: async (prompt) => prompt };

test("sealed text reaches the provider unchanged", async () => {
  assert.equal(await echo.complete(seal("Hello [[PERSON_1]]")), "Hello [[PERSON_1]]");
});

test("plain strings are refused at compile time", () => {
  // Checked by typecheck: the directive fails if this line ever compiles.
  // @ts-expect-error a plain string is not Protected
  const call = () => echo.complete("Hello Mario Rossi");
  assert.equal(typeof call, "function");
});

test("the package does not export seal", () => {
  assert.equal("seal" in api, false);
});
