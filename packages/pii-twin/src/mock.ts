import type { Provider } from "./contracts.ts";
import type { Protected } from "./protected.ts";

export interface MockProviderOptions {
  /** Fixed answer, or one built from the prompt. By default it sends back the prompt it received. */
  answer?: string | ((prompt: Protected) => string);
}

/** Stand-in for the AI service, for tests on a project: nothing leaves the computer. */
export function createMockProvider(options: MockProviderOptions = {}): Provider {
  const { answer = echo } = options;
  return {
    async complete(prompt) {
      return typeof answer === "function" ? answer(prompt) : answer;
    },
  };
}

// Sending the prompt back lets the reveal show it with the real names: the whole round trip is visible.
function echo(prompt: string): string {
  return `Mock answer. Prompt received:\n\n${prompt}`;
}
