import {
  type Language,
  RESULT_MARKER,
  classify,
  safeRelativePath,
} from '../classify.ts';

import { createHash } from 'node:crypto';

/** A check as the API hands it to the runner. */
export interface RunnerCheck {
  check_id: string;
  requirement?: string;
  language: Language | null;
  /** The directory of the repository that holds the code under test. */
  path: string;
  held_back: boolean;
  test_path: string | null;
  code: string | null;
  /** Set for a rubric check: a model reads these files; nothing runs. */
  rubric?: {
    statement: string;
    files: string[];
    model: string;
    /** What the spec owner said when the model was unsure before. */
    notes?: string[];
  } | null;
}

export interface RunnerResult {
  check_id: string;
  /** ambiguous: only from a rubric check, when the model could not decide. */
  result: 'passed' | 'failed' | 'error' | 'not_found' | 'ambiguous';
  message: string | null;
  duration_ms: number;
  log_hash: string;
  /** Where a rubric verdict rests: paths and lines, never code. */
  citations?: Array<{ path: string; start_line: number; end_line: number }>;
}

export interface CheckGroup {
  language: Language;
  path: string;
  heldBack: boolean;
  checks: RunnerCheck[];
}

const NOT_FOUND_MARKER = 'TRUELINE_SUBJECT_NOT_FOUND';
const MAX_MESSAGE = 1500;

/**
 * One container per language and directory, and a separate one for the
 * held-back checks: the code under test must not be able to carry what it
 * saw of them into a visible check's message. A check that cannot run at all
 * (no code, an unknown language, an unsafe path) is returned as a result.
 */
export function groupChecks(checks: RunnerCheck[]) {
  const groups = new Map<string, CheckGroup>();
  const unrunnable: RunnerResult[] = [];

  for (const check of checks) {
    const language = check.language;
    let usable = language === 'python' || language === 'typescript';

    try {
      if (check.path !== '') safeRelativePath(check.path);
      safeRelativePath(check.test_path ?? '');
    } catch {
      usable = false;
    }

    if (!usable || !check.code || !language) {
      unrunnable.push({
        check_id: check.check_id,
        result: 'error',
        message: 'The runner could not run this check',
        duration_ms: 0,
        log_hash: hash(''),
      });

      continue;
    }

    const key = `${language}\n${check.path}\n${check.held_back}`;

    const group = groups.get(key) ?? {
      language,
      path: check.path,
      heldBack: check.held_back,
      checks: [],
    };

    group.checks.push(check);
    groups.set(key, group);
  }

  return { groups: [...groups.values()], unrunnable };
}

/**
 * Turn what the test program printed into the result that is reported.
 * Only the check's own assertion message leaves the pipeline, never the log
 * (PRD R46), and nothing at all for a held-back check (PRD R30).
 */
export function toResult(
  check: RunnerCheck,
  language: Language,
  exitCode: number,
  output: string,
  durationMs: number,
): RunnerResult {
  const { outcome } = classify(language, exitCode, output);

  const result =
    outcome === 'error' && output.includes(NOT_FOUND_MARKER)
      ? 'not_found'
      : outcome;

  return {
    check_id: check.check_id,
    result,
    message:
      result === 'passed' || check.held_back
        ? null
        : assertionMessage(language, output),
    duration_ms: Math.round(durationMs),
    log_hash: hash(output),
  };
}

export function assertionMessage(language: Language, output: string) {
  let message: string;

  if (language === 'python') {
    // pytest marks the lines of the failure itself with a leading E
    message = output
      .split('\n')
      .filter((line) => /^E\s/.test(line))
      .map((line) => line.replace(/^E\s{1,3}/, ''))
      .join('\n');
  } else {
    try {
      const report = JSON.parse(output.split(RESULT_MARKER)[1] ?? '') as {
        testResults?: Array<{
          assertionResults?: Array<{ failureMessages?: string[] }>;
        }>;
      };

      message = (report.testResults ?? [])
        .flatMap((suite) => suite.assertionResults ?? [])
        .flatMap((test) => test.failureMessages ?? [])
        // the message without its stack
        .map((text) => text.split(/\n\s+at /)[0])
        .join('\n');
    } catch {
      message = '';
    }
  }

  message = message.trim();

  if (!message) {
    return null;
  }

  return message.length > MAX_MESSAGE
    ? `${message.slice(0, MAX_MESSAGE)}…`
    : message;
}

/** The result of every check of a group when the group could not run. */
export function groupFailure(
  group: CheckGroup,
  result: 'error' | 'not_found',
  message: string,
): RunnerResult[] {
  return group.checks.map((check) => ({
    check_id: check.check_id,
    result,
    message: check.held_back ? null : message,
    duration_ms: 0,
    log_hash: hash(''),
  }));
}

/**
 * The environment for the test program on the pipeline machine: nothing of
 * the pipeline's own, so no token or secret is within reach of a check.
 */
export function checkEnvironment(
  source: Record<string, string | undefined>,
  extra: Record<string, string>,
) {
  const kept = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'DOCKER_HOST'];

  return {
    ...Object.fromEntries(
      kept.flatMap((name) =>
        source[name] === undefined ? [] : [[name, source[name]]],
      ),
    ),
    ...extra,
  };
}

export function hash(text: string) {
  return createHash('sha256').update(text).digest('hex');
}
