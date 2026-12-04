import { test } from "node:test";
import assert from "node:assert/strict";
import { createMockProvider, MOCK_ANSWER } from "../src/mock.ts";
import { seal } from "../src/protected.ts";

test("by default it answers with a fixed text, without repeating the prompt", async () => {
  assert.equal(await createMockProvider().complete(seal("Question: Did [[PERSON_1]] pay?")), MOCK_ANSWER);
});

test("a fixed answer or a function of the prompt replaces the default", async () => {
  assert.equal(await createMockProvider({ answer: "OK" }).complete(seal("[[PERSON_1]]")), "OK");
  assert.equal(await createMockProvider({ answer: (prompt) => `${prompt.length}` }).complete(seal("abc")), "3");
});
