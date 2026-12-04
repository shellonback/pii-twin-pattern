import { test } from "node:test";
import assert from "node:assert/strict";
import { createMockProvider } from "../src/mock.ts";
import { seal } from "../src/protected.ts";

test("by default it sends back the prompt it received", async () => {
  const mock = createMockProvider();
  assert.equal(await mock.complete(seal("Question: Did [[PERSON_1]] pay?")), "Mock answer. Prompt received:\n\nQuestion: Did [[PERSON_1]] pay?");
});

test("a fixed answer or a function of the prompt replaces the default", async () => {
  assert.equal(await createMockProvider({ answer: "OK" }).complete(seal("[[PERSON_1]]")), "OK");
  assert.equal(await createMockProvider({ answer: (prompt) => `${prompt.length}` }).complete(seal("abc")), "3");
});
