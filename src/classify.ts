import { normalize } from 'node:path';

/**
 * What the proof runs and the pipeline runner share: how a test program's
 * output becomes an outcome. Nothing here starts a process.
 */
export type Language = 'python' | 'typescript';

/**
 * passed: every test passed.
 * failed: a test failed on its own assertion.
 * error: the check could not run, or broke for a reason other than an
 * assertion. This counts as neither a pass nor a fail (PRD R12).
 */
export type Outcome = 'passed' | 'failed' | 'error';

export interface SandboxResult {
  outcome: Outcome;
  output: string;
}

export const BRIDGE_DIR = new URL('../bridge/', import.meta.url);

export const RESULT_MARKER = '---TRUELINE-VITEST-JSON---';

const MAX_OUTPUT = 20_000;

export function classify(language: Language, code: number, output: string) {
  return language === 'python'
    ? classifyPytest(code, output)
    : classifyVitest(code, output);
}

export function classifyPytest(code: number, output: string): SandboxResult {
  const clipped = clip(output);

  if (code === 0) {
    return { outcome: 'passed', output: clipped };
  }

  // an assertion, or pytest's own verdict such as "DID NOT RAISE"
  const assertionFailed = /^E\s+(assert\b|AssertionError|Failed: )/m.test(
    output,
  );

  return {
    outcome: code === 1 && assertionFailed ? 'failed' : 'error',
    output: clipped,
  };
}

/**
 * Reads vitest's JSON report. A run with no tests, a suite that failed to
 * load, or a test that failed without an assertion is an error.
 */
export function classifyVitest(code: number, output: string): SandboxResult {
  const [log = '', json = ''] = output.split(RESULT_MARKER);
  const clipped = clip(log);

  let report: VitestReport;

  try {
    report = JSON.parse(json) as VitestReport;
  } catch {
    return { outcome: 'error', output: clipped };
  }

  const tests = (report.testResults ?? []).flatMap(
    (suite) => suite.assertionResults ?? [],
  );

  const failed = tests.filter((test) => test.status === 'failed');

  if (tests.length === 0 || (failed.length === 0 && code !== 0)) {
    return { outcome: 'error', output: clipped };
  }

  if (failed.length === 0) {
    return { outcome: 'passed', output: clipped };
  }

  const messages = failed.flatMap((test) => test.failureMessages ?? []);

  const allAssertions = messages.every(isAssertionMessage);

  return {
    outcome: allAssertions ? 'failed' : 'error',
    output: clip(`${messages.join('\n')}\n${log}`),
  };
}

/**
 * Whether a vitest failure is the check's own judgment: an assertion, or an
 * expected rejection that did not happen. A property that failed counts
 * only when what made it fail is one of those.
 */
function isAssertionMessage(message: string) {
  const judgment =
    /AssertionError|promise resolved [\s\S]*? instead of rejecting/;

  if (/Property failed/.test(message)) {
    const cause = message.slice(message.indexOf('Property failed'));

    return judgment.test(cause);
  }

  return judgment.test(message);
}

interface VitestReport {
  testResults?: Array<{
    assertionResults?: Array<{
      status: string;
      failureMessages?: string[];
    }>;
  }>;
}

/**
 * A path written by the model must stay inside the sandbox directory and
 * must be safe to quote in the shell command.
 */
export function safeRelativePath(path: string) {
  const normalized = normalize(path);

  if (
    !/^[A-Za-z0-9_./-]+$/.test(path) ||
    normalized.startsWith('..') ||
    normalized.startsWith('/')
  ) {
    throw new Error(`Unsafe path: ${path}`);
  }

  return normalized;
}

function clip(text: string) {
  return text.length > MAX_OUTPUT ? text.slice(-MAX_OUTPUT) : text;
}
