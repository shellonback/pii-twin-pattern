import type { Provider } from "./contracts.ts";
import type { Protected } from "./protected.ts";

export interface MockProviderOptions {
  /** Fixed answer, or one built from the prompt. */
  answer?: string | ((prompt: Protected) => string);
}

/** The default answer: what matters in a test is the prompt the gate built, returned by gate.ask. */
export const MOCK_ANSWER = "Mock answer: prompt received.";

/** Stand-in for the AI service, for tests on a project: nothing leaves the computer. */
export function createMockProvider(options: MockProviderOptions = {}): Provider {
  const { answer = MOCK_ANSWER } = options;
  return {
    name: "mock",
    async complete(prompt) {
      return typeof answer === "function" ? answer(prompt) : answer;
    },
  };
}
