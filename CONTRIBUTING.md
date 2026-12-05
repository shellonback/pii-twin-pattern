# Contributing

Thanks for looking at PII Twin. Issues, questions and pull requests are welcome.

## One rule first: invented data only

Never put real personal data in an issue, a pull request, a test or a fixture: no real documents, names, emails, phone numbers, IBANs or logs from a real system. Reproduce the problem with invented values, as the tests and `examples/` do (`example.com` and `.example` domains, made-up names). If a problem shows only on real documents, describe its shape ("a surname that is also a city") rather than pasting the text.

## Setup

Requirements: Node ≥ 22.18 (see `.nvmrc`). Docker only for the recognizer and the full demo.

```bash
npm install
npm run typecheck
npm test
npm run quickstart
```

The recognizer is tested inside its own image, with pinned and hashed dependencies:

```bash
docker build --target test -t pii-twin-recognizer:test recognizer
docker run --rm pii-twin-recognizer:test
```

CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the same commands.

## Where things are

| Path | Content |
|---|---|
| `packages/pii-twin` | The library: `src/` and `test/` (Node's built-in test runner, TypeScript run directly) |
| `recognizer` | The reference recognizer service: `src/`, `tests/` (pytest), `Dockerfile` |
| `examples/quickstart` | The two-document script |
| `examples/demo` | The full demo and the coverage measure |
| `docs/reference.md` | Rules, thresholds, interfaces |

## Pull requests

- Branch from `main` and open the pull request against `main`.
- Open an issue first for anything that changes a public interface or one of the rules of the pattern (hash, versions, fail-closed, final check, single exit).
- Add or update a test for every change in behaviour. A change that lets text leave in a new way needs a test that shows what leaves.
- Keep the documentation true to the code: if the README or `docs/reference.md` describes what you changed, update it in the same pull request.
- Keep the library free of runtime dependencies unless the issue agreed otherwise.
- Error messages and logs carry ids, counts and reasons, never values.

## Reporting

- Bugs and ideas: [GitHub issues](https://github.com/shellonback/pii-twin-pattern/issues).
- A value the recognizer missed is a coverage problem, not a vulnerability: open a normal issue with an invented example, the model and the configuration used.
- Vulnerabilities: see [SECURITY.md](SECURITY.md).
- Conduct: see [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Licence

By contributing you agree that your contribution is released under the [MIT licence](LICENSE) of this repository.
