# PII Twin quickstart

One script that shows the pattern on two invented documents. No Docker, no API key, no network.

```bash
npm install          # from the repository root
npm run quickstart
```

Requires Node ≥ 22.18. The script prints seven steps:

1. the two original documents, which mention the same person, the same company and a contact each;
2. their twins, with the hash of the original and the versions stored next to each;
3. the code map, as the project reads it with its key;
4. the complete prompt the AI service receives for a question;
5. the answer as the service wrote it, and as the user reads it: names are back, `[EMAIL]` and `[PHONE]` are not;
6. a blocked send: a document changes while the recognizer is down, the gate closes and the service receives nothing;
7. the recognizer comes back: the gate reopens, and the changed document gets a new twin before it is sent.

Each step is checked with an assertion, so the script fails if the output stops matching what it claims. Hashes change at every run, because the vault key is random.

## What is real here

The twins, the hashes and versions, the code map, the vault (in memory), the gate, the final check, the register and the return to real names are the library in [`packages/pii-twin`](../../packages/pii-twin).

Two parts are stand-ins written in [`quickstart.ts`](quickstart.ts):

- **The recognizer** is two regular expressions, for emails and phone numbers. It has no NER model: people and companies are found because they are in the project's registry of known names. A name that is not in the registry would stay in clear here.
- **The AI service** is a mock that answers with the codes it received.

The [full demo](../demo/README.md) uses the reference recognizer, with an NER model and Presidio patterns, and finds names that no registry lists.
