import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createHttpRecognizer, createTwin, defineConfig, fold, openVault } from "@shellonback/pii-twin";
import { openProjectAdapter } from "./adapter.ts";
import { PROJECT_DB, seed } from "./seed.ts";

/** A value that must not appear in clear; with its type the report can say which target it counts for. */
type Hidden = string | { value: string; type?: string };

/** A text of the test set, with what must not appear in clear after protection and what must stay. */
interface Sample {
  text: string;
  hidden?: Hidden[];
  kept?: string[];
}

interface TestSet {
  notes: (Sample & { id: string })[];
  questions: Sample[];
}

/** The test targets of the pattern: least share of hidden values covered, by kind of data. */
const TARGETS: { name: string; types: string[]; least: number }[] = [
  { name: "Names", types: ["PERSON", "NAME", "COMPANY"], least: 95 },
  { name: "Contacts, addresses and postcodes", types: ["EMAIL", "PHONE", "ADDRESS", "POSTCODE"], least: 98 },
  { name: "Websites", types: ["URL"], least: 100 },
];

const recognizerUrl = process.env["RECOGNIZER_URL"];
if (!recognizerUrl) {
  console.error("Missing RECOGNIZER_URL: see examples/demo/README.md");
  process.exit(2);
}

const data = JSON.parse(readFileSync(join(import.meta.dirname, "data.json"), "utf8")) as TestSet;
seed(PROJECT_DB, true);
const project = openProjectAdapter(PROJECT_DB);
const config = defineConfig();
// A vault in memory with a key of its own: the measure never touches the demo's vault.
const vault = openVault({ path: ":memory:", key: randomBytes(32), config });
const quiet = { info() {}, warn() {}, error: (message: string) => console.error(message) };
const twin = createTwin({
  config, vault, recognizer: createHttpRecognizer({ url: recognizerUrl }), notes: project.notes, names: project.names, logger: quiet,
});

const kept = { all: 0, lost: 0 };
/** Hidden values by type: how many there are and how many stayed in clear. */
const byType = new Map<string, { all: number; leaked: number }>();
/** What went wrong, value by value; and the reasons the measure fails. */
const details: string[] = [];
const failures: string[] = [];
const times: number[] = [];
const annotated = new Set<string>();
const known = (value: string) => fold(value).trim().replace(/\s+/gu, " ");

function check(where: string, sample: Sample, output: string): void {
  for (const item of sample.hidden ?? []) {
    const { value, type = "UNTYPED" } = typeof item === "string" ? { value: item } : item;
    annotated.add(known(value));
    const count = byType.get(type) ?? byType.set(type, { all: 0, leaked: 0 }).get(type)!;
    count.all++;
    if (output.includes(value)) {
      count.leaked++;
      details.push(`${where}: ${type} "${value}" is still in clear`);
    }
  }
  for (const value of sample.kept ?? []) {
    kept.all++;
    if (!output.includes(value)) {
      kept.lost++;
      details.push(`${where}: "${value}" was covered but must stay`);
    }
  }
}

let remembered: string[] = [];
let coded = 0;

try {
  await twin.refresh();
  // As in the project: the whole archive first, so the questions meet the names the notes taught.
  const report = await twin.runJob();
  if (report.failed > 0) failures.push(`${report.failed} notes could not be protected`);
  for (const note of data.notes) {
    const pair = await twin.pair(note.id);
    if (pair) check(`note ${note.id}`, note, pair.text);
    else failures.push(`note ${note.id} has no pair`);
  }
  for (const [index, question] of data.questions.entries()) {
    const started = performance.now();
    const { text } = await twin.protect(question.text, { mode: "full" });
    times.push(performance.now() - started);
    check(`question ${index + 1}`, question, text);
  }
  remembered = (await vault.remembered.list()).map((name) => name.value);
  coded = (await vault.codes.list({ limit: 1_000_000 })).length;
} catch (error) {
  console.error(`Measure stopped: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
} finally {
  vault.close();
  project.close();
}

const share = (part: number, whole: number) => (whole === 0 ? "n/a" : `${((100 * part) / whole).toFixed(1)}%`);
const sum = (types: readonly string[]) =>
  types.reduce((total, type) => ({ all: total.all + (byType.get(type)?.all ?? 0), leaked: total.leaked + (byType.get(type)?.leaked ?? 0) }), { all: 0, leaked: 0 });

console.log(`Texts: ${data.notes.length} notes, ${data.questions.length} questions\n`);
console.log("Hidden values covered, by target:");
for (const { name, types, least } of TARGETS) {
  const { all, leaked } = sum(types);
  // A kind of data the test set does not hold is not measured: it neither passes nor fails.
  const met = all === 0 ? "not in the test set" : (100 * (all - leaked)) / all >= least ? "met" : "MISSED";
  console.log(`  ${name}: ${all - leaked}/${all} (${share(all - leaked, all)}), target ${least}%: ${met}`);
  if (met === "MISSED") failures.push(`${name} under ${least}%`);
}
console.log("Hidden values covered, by type:");
for (const [type, { all, leaked }] of [...byType].sort(([a], [b]) => a.localeCompare(b))) {
  console.log(`  ${type}: ${all - leaked}/${all} (${share(all - leaked, all)})`);
}
const targeted = new Set(TARGETS.flatMap((target) => target.types));
const others = sum([...byType.keys()].filter((type) => !targeted.has(type)));
// Types with no target of their own (an IBAN, a card number) must still never be in clear.
if (others.leaked > 0) failures.push(`${others.leaked} values of other types in clear`);

console.log(`\nKept values left in clear: ${kept.all - kept.lost}/${kept.all} (${share(kept.all - kept.lost, kept.all)})`);
if (kept.lost > 0) failures.push(`${kept.lost} values covered that must stay`);

// A word remembered by mistake is then covered in every text: the target is about zero.
const wrong = remembered.filter((value) => !annotated.has(known(value)));
console.log(`Dictionary: ${coded} codes, ${remembered.length} names learned, ${wrong.length} not among the annotated values`);
for (const value of wrong) details.push(`dictionary: "${value}" was learned but is not an annotated value`);
if (wrong.length > 0) failures.push(`${wrong.length} wrong words in the dictionary`);

const slowest = Math.max(0, ...times);
console.log(`Protecting a question: ${slowest.toFixed(0)} ms at most, target 1000 ms: ${slowest <= 1000 ? "met" : "MISSED"}`);
if (slowest > 1000) failures.push("a question took more than 1 s");

// The test set is fictional, so its values can be printed; on real data keep this output out of the logs.
if (details.length > 0) console.log(`\nDetails:\n${details.map((line) => `  - ${line}`).join("\n")}`);
console.log(failures.length > 0 ? `\nFAILED: ${failures.join("; ")}` : "\nAll targets met");
process.exit(failures.length > 0 ? 1 : 0);
