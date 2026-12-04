"""Asks the PII Twin sidecar a question, as a Python project would. Standard library only."""

import json
import os
import sys
import urllib.error
import urllib.request


def ask(base_url: str, question: str) -> dict:
    request = urllib.request.Request(
        f"{base_url.rstrip('/')}/api/ask",
        data=json.dumps({"question": question}).encode("utf-8"),
        headers={"content-type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)
    except urllib.error.HTTPError as error:
        # The gate refused: nothing was sent, the body says why.
        return json.load(error)


def main() -> int:
    base_url = os.environ.get("DEMO_URL")
    if not base_url or len(sys.argv) < 2:
        print('Usage: DEMO_URL=<sidecar address> python ask.py "your question"', file=sys.stderr)
        return 2
    result = ask(base_url, " ".join(sys.argv[1:]))
    if "prompt" in result:
        print("Prompt sent to the AI service:\n")
        print(result["prompt"])
        print("\nAnswer:", result["answer"])
    else:
        print("Nothing was sent:", result.get("error"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
