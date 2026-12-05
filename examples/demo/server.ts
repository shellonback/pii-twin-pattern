import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import {
  createGate,
  createHttpRecognizer,
  createMockProvider,
  createTwin,
  defineConfig,
  GateClosedError,
  openVault,
} from "@shellonback/pii-twin";
import { openProjectAdapter } from "./adapter.ts";
import { PROJECT_DB, seed } from "./seed.ts";

/** Reads a required setting from the environment. */
function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing ${name}: see examples/demo/README.md`);
    process.exit(1);
  }
  return value;
}

const key = Buffer.from(required("PII_TWIN_KEY"), "base64");
const recognizerUrl = required("RECOGNIZER_URL");
// Loopback by default: the vault pages show values in clear.
const host = process.env["HOST"] ?? "127.0.0.1";
const port = Number(process.env["PORT"] ?? 3000);

seed(PROJECT_DB);
const project = openProjectAdapter(PROJECT_DB);
const config = defineConfig();
const vault = openVault({ path: join(import.meta.dirname, "vault.sqlite"), key, config });
const recognizer = createHttpRecognizer({ url: recognizerUrl });
const twin = createTwin({ config, vault, recognizer, notes: project.notes, names: project.names });

/** What the mock writes back: the codes of the question, as an AI service that saw only codes would. */
function mockAnswer(prompt: string): string {
  const codes = (text: string) => [...new Set(text.match(/\[\[[A-Z][A-Z0-9_]*_\d+\]\]/g) ?? [])];
  const asked = codes(prompt.split("\n\nQuestion: ").at(-1) ?? "");
  const about = (asked.length > 0 ? asked : codes(prompt)).slice(0, 3);
  if (about.length === 0) return "Mock answer: the prompt held no codes, so there is no name to put back.";
  return `Mock answer: I saw only codes. I can tell you about ${about.join(" and ")}, but not who they are.`;
}

// Mock of the AI service: the demo shows what would leave, without sending it anywhere.
const provider = createMockProvider({ answer: mockAnswer });
const gate = createGate({
  twin,
  codes: vault.codes,
  exits: vault.exits,
  provider,
  config,
  instructions: "You help the sales team. Answer from the notes.",
});

// The vault pages show values in clear: a page of another site, open in the same browser, must not reach them.
// DEMO_HOSTS adds the names the sidecar is reached by when HOST is not the loopback.
const names = ["127.0.0.1", "localhost", "[::1]"].includes(host) ? ["127.0.0.1", "localhost", "[::1]"] : [host];
const allowedHosts = new Set([...names.map((name) => `${name}:${port}`), ...(process.env["DEMO_HOSTS"] ?? "").split(",").map((name) => name.trim()).filter(Boolean)]);

/** Why a request is refused before it is read, or undefined if it may pass. */
function refusal(request: IncomingMessage): { status: number; error: string } | undefined {
  if (!allowedHosts.has(request.headers.host ?? "")) return { status: 403, error: "Unknown host" };
  const origin = request.headers.origin;
  if (origin !== undefined && !allowedHosts.has(origin.replace(/^https?:\/\//, ""))) return { status: 403, error: "Request from another site" };
  // A form of another site cannot send JSON without asking first.
  if (request.method === "POST" && !/^application\/json\b/i.test(request.headers["content-type"] ?? "")) {
    return { status: 415, error: "content-type must be application/json" };
  }
  return undefined;
}

// Read at each request: an edit to the page shows on reload.
const page = (): Buffer => readFileSync(join(import.meta.dirname, "public", "index.html"));
// Example questions of the test set, shown on the page.
const questions = (JSON.parse(readFileSync(join(import.meta.dirname, "data.json"), "utf8")).questions as { text: string; case: string }[])
  .map(({ text, case: about }) => ({ text, case: about }));

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error("Request too large");
    chunks.push(chunk as Buffer);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
}

const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://demo");
  const refused = refusal(request);
  if (refused) return send(response, refused.status, { error: refused.error });
  try {
    if (request.method === "GET" && url.pathname === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(page());
    } else if (request.method === "POST" && url.pathname === "/api/ask") {
      const { question } = await readJson(request);
      if (typeof question !== "string" || !question.trim()) return send(response, 400, { error: "question is required" });
      const notes = project.search(question);
      try {
        const result = await gate.ask(question, { notes });
        // Clients get the prompt and the answer; the register record stays on the sidecar.
        // rawAnswer is the answer before the names were put back: the mock always gives the same one for a prompt.
        send(response, 200, { notes, prompt: result.prompt, answer: result.answer, rawAnswer: mockAnswer(result.prompt), exitId: result.exit });
      } catch (error) {
        const [exit] = await vault.exits.list({ limit: 1 });
        // 503: the gate is closed for everyone; 502: only this question failed, in the protection or at the AI service.
        const status = error instanceof GateClosedError ? 503 : 502;
        send(response, status, { notes, error: error instanceof Error ? error.message : String(error), exitId: exit?.id });
      }
    } else if (request.method === "POST" && url.pathname === "/api/reveal") {
      const { text, exitId } = await readJson(request);
      if (typeof text !== "string" || typeof exitId !== "string") return send(response, 400, { error: "text and exitId are required" });
      // Only the codes recorded for that sending come back in clear.
      send(response, 200, { text: await gate.reveal(text, exitId) });
    } else if (request.method === "POST" && url.pathname === "/api/protect") {
      const { text } = await readJson(request);
      if (typeof text !== "string") return send(response, 400, { error: "text is required" });
      const protection = await twin.protect(text, { mode: "full" });
      send(response, 200, { text: protection.text, spans: protection.spans });
    } else if (request.method === "GET" && url.pathname === "/api/codes") {
      send(response, 200, await vault.codes.list({ limit: 200 }));
    } else if (request.method === "GET" && url.pathname === "/api/pairs") {
      send(response, 200, await vault.pairs.list({ limit: 200 }));
    } else if (request.method === "GET" && url.pathname === "/api/exits") {
      send(response, 200, await vault.exits.list({ limit: 200 }));
    } else if (request.method === "GET" && url.pathname.startsWith("/api/exits/")) {
      const exit = await vault.exits.get(decodeURIComponent(url.pathname.slice("/api/exits/".length)));
      if (exit) send(response, 200, exit);
      else send(response, 404, { error: "Not found" });
    } else if (request.method === "GET" && url.pathname === "/api/notes") {
      send(response, 200, project.all());
    } else if (request.method === "GET" && url.pathname === "/api/questions") {
      send(response, 200, questions);
    } else if (request.method === "GET" && url.pathname === "/api/status") {
      send(response, 200, { gate: gate.status(), versions: twin.versions() ?? null });
    } else {
      send(response, 404, { error: "Not found" });
    }
  } catch (error) {
    // Messages carry reasons, never the text of a request.
    send(response, 500, { error: error instanceof Error ? error.message : String(error) });
  }
});

// The first round runs in the background: questions are answered at once, each note protected when it is needed.
await twin.start();
server.listen(port, host, () => console.log(`PII Twin demo on http://${host}:${port}`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    server.close();
    gate.close();
    await twin.stop();
    vault.close();
    project.close();
    process.exit(0);
  });
}
