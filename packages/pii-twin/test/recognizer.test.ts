import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { codePointOffsets, createHttpRecognizer, RecognizerError } from "../src/recognizer.ts";

type Handler = (body: any, request: IncomingMessage, response: ServerResponse) => void;

/** A stand-in recognizer service on a free port, closed after the test; it records every request body. */
async function fakeService(t: TestContext, handler: Handler) {
  const requests: { path: string | undefined; body: any }[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => (raw += chunk));
    request.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ path: request.url, body });
      handler(body, request, response);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  t.after(() => (server.listening ? close() : undefined));
  return { url: `http://127.0.0.1:${port}`, requests, close };
}

const json = (response: ServerResponse, value: unknown, status = 200) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(typeof value === "string" ? value : JSON.stringify(value));
};

type FindingLike = { source: unknown; type: unknown; [field: string]: unknown };

/** The sources of the findings, each declaring the types it gave. */
const declaredBy = (findings: FindingLike[]) => {
  const recognizers: Record<string, unknown[]> = {};
  for (const { source, type } of findings) (recognizers[String(source)] ??= []).push(type);
  return recognizers;
};

/** A full answer with findings given in Unicode characters, like the Python service. */
const answer = (findings: FindingLike[], version = "abc123def456") =>
  ({ version, recognizers: declaredBy(findings), findings });

const answering = (findings: FindingLike[], version?: string): Handler =>
  (_body, _request, response) => json(response, answer(findings, version));

const finding = (start: number, end: number, type = "PERSON", source = "recognizer:example/ner") =>
  ({ start, end, type, score: 0.97, source });

/** Rejects with a RecognizerError of the given reason. */
const failsWith = (promise: Promise<unknown>, reason: string) =>
  assert.rejects(promise, (error: unknown) => error instanceof RecognizerError && error.reason === reason);

test("sends the text and mode, and returns the version with the findings", async (t) => {
  const service = await fakeService(t, answering([finding(5, 16)]));
  const text = "Call Emma Clarke";
  const analysis = await createHttpRecognizer({ url: service.url }).analyze(text);
  assert.deepEqual(service.requests, [{ path: "/analyze", body: { text, mode: "full" } }]);
  assert.deepEqual(analysis, {
    version: "abc123def456",
    recognizers: { "recognizer:example/ner": ["PERSON"] },
    rules: [],
    findings: [{ start: 5, end: 16, type: "PERSON", score: 0.97, source: "recognizer:example/ner" }],
  });
});

test("the patterns mode reaches the service", async (t) => {
  const service = await fakeService(t, answering([]));
  await createHttpRecognizer({ url: service.url }).analyze("Hi", { mode: "patterns" });
  assert.equal(service.requests[0]?.body.mode, "patterns");
});

test("offsets in Unicode characters become JavaScript string positions", async (t) => {
  // Python counts the emoji as 1 character: "Emma Clarke" starts at 7 there and at 8 here.
  const text = "Call 😀 Emma Clarke and 👩‍💻 liam@bluefin.example";
  const service = await fakeService(t, answering([finding(7, 18), finding(27, 47, "EMAIL", "recognizer:EmailRecognizer")]));
  const { findings } = await createHttpRecognizer({ url: service.url }).analyze(text);
  assert.deepEqual(findings.map((f) => text.slice(f.start, f.end)), ["Emma Clarke", "liam@bluefin.example"]);
  assert.equal(findings[0]?.start, 8);
});

test("accents written as two characters keep their offsets", async (t) => {
  // "é" as "e" + combining accent: two characters on both sides, nothing to move.
  const text = "Call René Dubois";
  const service = await fakeService(t, answering([finding(5, 17)]));
  const { findings } = await createHttpRecognizer({ url: service.url }).analyze(text);
  assert.equal(text.slice(findings[0]!.start, findings[0]!.end), "René Dubois");
});

test("character offsets map every position, end of text included", () => {
  assert.deepEqual(codePointOffsets("a😀b"), [0, 1, 3, 4]);
  assert.deepEqual(codePointOffsets(""), [0]);
  // A lone surrogate is one character on both sides.
  assert.deepEqual(codePointOffsets("a\ud800b"), [0, 1, 2, 3]);
});

test("a base address with a path keeps it", async (t) => {
  const service = await fakeService(t, answering([]));
  await createHttpRecognizer({ url: `${service.url}/recognizer` }).analyze("Hi");
  assert.equal(service.requests[0]?.path, "/recognizer/analyze");
});

test("version comes from the health check", async (t) => {
  const service = await fakeService(t, (_body, _request, response) => json(response, { status: "ready", version: "abc123def456" }));
  assert.equal(await createHttpRecognizer({ url: service.url }).version(), "abc123def456");
  assert.equal(service.requests[0]?.path, "/health");
});

test("a health check that is not ready is refused", async (t) => {
  const service = await fakeService(t, (_body, _request, response) => json(response, { status: "starting" }));
  await failsWith(createHttpRecognizer({ url: service.url }).version(), "invalid-response");
});

test("an error status is reported without reading the body", async (t) => {
  const text = "Call Emma Clarke";
  // Validation errors echo the input back: it must never reach the error message.
  const service = await fakeService(t, (body, _request, response) => json(response, { detail: [{ input: body.text }] }, 422));
  const error = await createHttpRecognizer({ url: service.url }).analyze(text).catch((e: unknown) => e);
  assert.ok(error instanceof RecognizerError);
  assert.equal(error.reason, "http");
  assert.equal(error.status, 422);
  assert.ok(!error.message.includes("Emma") && !String(error.cause ?? "").includes("Emma"));
});

test("a server error is reported", async (t) => {
  const service = await fakeService(t, (_body, _request, response) => json(response, "Internal error", 500));
  await failsWith(createHttpRecognizer({ url: service.url }).analyze("Hi"), "http");
});

test("an answer that is not JSON is refused", async (t) => {
  const service = await fakeService(t, (_body, _request, response) => json(response, "<html>proxy</html>"));
  await failsWith(createHttpRecognizer({ url: service.url }).analyze("Hi"), "invalid-response");
});

for (const [name, bad] of [
  ["missing version", { ...answer([]), version: undefined }],
  ["missing findings", { ...answer([]), findings: undefined }],
  ["missing recognizers", { ...answer([finding(5, 16)]), recognizers: undefined }],
  ["offset past the end", answer([finding(5, 17)])],
  ["empty span", answer([finding(5, 5)])],
  ["negative offset", answer([finding(-1, 4)])],
  ["fractional offset", answer([finding(1.5, 4)])],
  ["lower-case type", answer([finding(5, 16, "person")])],
  ["source not a recognizer", answer([finding(5, 16, "PERSON", "dictionary")])],
  ["score above 1", answer([{ ...finding(5, 16), score: 1.2 }])],
  ["score not a number", answer([{ ...finding(5, 16), score: "high" }])],
  ["undeclared source", { ...answer([finding(5, 16)]), recognizers: { "recognizer:other": ["PERSON"] } }],
  ["type not declared by its source", { ...answer([finding(5, 16)]), recognizers: { "recognizer:example/ner": ["COMPANY"] } }],
  ["recognizer types not a list", { ...answer([]), recognizers: { "recognizer:example/ner": "PERSON" } }],
] as const) {
  test(`a wrong answer is refused as a whole: ${name}`, async (t) => {
    const service = await fakeService(t, (_body, _request, response) => json(response, bad));
    await failsWith(createHttpRecognizer({ url: service.url }).analyze("Call Emma Clarke"), "invalid-response");
  });
}

test("a slow service is cut at the timeout of the mode", async (t) => {
  const service = await fakeService(t, (_body, _request, response) => setTimeout(() => json(response, answer([])), 500));
  const recognizer = createHttpRecognizer({ url: service.url, timeouts: { patterns: 50 } });
  const started = performance.now();
  await failsWith(recognizer.analyze("Hi", { mode: "patterns" }), "timeout");
  assert.ok(performance.now() - started < 400);
});

test("a service that is down is reported as unreachable", async (t) => {
  const service = await fakeService(t, answering([]));
  await service.close();
  await failsWith(createHttpRecognizer({ url: service.url }).analyze("Hi"), "unreachable");
});

test("wrong timeouts are refused at creation", () => {
  assert.throws(() => createHttpRecognizer({ url: "http://recognizer:8000", timeouts: { full: 0 } }), RangeError);
  assert.throws(() => createHttpRecognizer({ url: "http://recognizer:8000", timeouts: { patterns: Number.NaN } }), RangeError);
});

test("an unknown mode is refused before any request", async (t) => {
  const service = await fakeService(t, answering([]));
  const recognizer = createHttpRecognizer({ url: service.url });
  await assert.rejects(recognizer.analyze("Hi", { mode: "everything" as never }), RangeError);
  assert.equal(service.requests.length, 0);
});

test("the recognizers of the answer come back with their types", async (t) => {
  const service = await fakeService(t, (_body, _request, response) =>
    json(response, { version: "v1", recognizers: { "recognizer:example/ner": ["PERSON", "COMPANY"], "recognizer:EmailRecognizer": ["EMAIL"] }, findings: [] }));
  const { recognizers } = await createHttpRecognizer({ url: service.url }).analyze("Hi");
  assert.deepEqual(recognizers, { "recognizer:example/ner": ["PERSON", "COMPANY"], "recognizer:EmailRecognizer": ["EMAIL"] });
});

test("a timeout for one call replaces the one of the mode", async (t) => {
  const service = await fakeService(t, (_body, _request, response) => setTimeout(() => json(response, answer([])), 300));
  const recognizer = createHttpRecognizer({ url: service.url });
  await failsWith(recognizer.analyze("Hi", { mode: "full", timeout: 50 }), "timeout");
  await assert.rejects(recognizer.analyze("Hi", { timeout: 0 }), RangeError);
});

test("rules come back as the sources that are certain", async (t) => {
  const findings = [finding(5, 16), finding(20, 36, "EMAIL", "recognizer:EmailRecognizer")];
  const service = await fakeService(t, (_body, _request, response) => json(response, { ...answer(findings), rules: ["recognizer:EmailRecognizer"] }));
  const analysis = await createHttpRecognizer({ url: service.url }).analyze("Call Emma Clarke at emma@example.com");
  assert.deepEqual(analysis.rules, ["recognizer:EmailRecognizer"]);
});

test("a rule that is not a declared source is refused", async (t) => {
  const service = await fakeService(t, (_body, _request, response) => json(response, { ...answer([finding(5, 16)]), rules: ["recognizer:Unknown"] }));
  await failsWith(createHttpRecognizer({ url: service.url }).analyze("Call Emma Clarke"), "invalid-response");
});
