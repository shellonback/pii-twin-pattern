# Security

## Reporting a vulnerability

Please do not open a public issue for a vulnerability.

Report it privately through GitHub: on the repository page, **Security → Report a vulnerability** ([direct link](https://github.com/shellonback/pii-twin-pattern/security/advisories/new)). Describe what happens, how to reproduce it and which version or commit you used.

If that form is not available, contact Shellonback through [shellonback.com](https://www.shellonback.com) and ask for a private channel, without putting the details in the first message.

Use invented data in the report. If the problem appeared on real documents, do not attach them: describe the shape of the text instead.

## What counts as a vulnerability

- Text that reaches the `Provider` without having passed the protection and the final check.
- A way to read values of the code map without the vault key, or to have codes turned back that were not part of a sending.
- Values written to logs, error messages or the exit register.
- A flaw in the vault's encryption or key handling.
- A way to reach the recognizer service, or the demo's pages, from outside the machine in the documented setup.

## What does not

- A name or a contact the recognizer did not find. Recognition has false negatives by nature and coverage is measured per project: please open a normal issue with an invented example.
- Re-identification from context in a protected text.
- Access by someone who already controls the server and the vault key.

The project is maintained by Shellonback.

## Supported versions

The project is at version 0.0.0: fixes go to the `main` branch only.
