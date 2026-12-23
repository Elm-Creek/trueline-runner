import type { RunnerCheck, RunnerResult } from './plan.ts';

export interface StartedRun {
  run: {
    id: string;
    kind: 'dry' | 'gated' | 'baseline';
    note: string | null;
    /** Send results and hashes only, no assertion text. */
    strict?: boolean;
    /** Held-back checks are withheld until a reviewer releases the pull request. */
    held_back_paused?: boolean;
    work_item: { number: number; name: string; requirements: string[] } | null;
  };
  checks: RunnerCheck[];
}

export interface RunOutcome {
  kind: 'dry' | 'gated' | 'baseline';
  overall: 'pass' | 'fail' | null;
  /** Whether Trueline posted its check on the commit. */
  check?:
    | 'posted'
    | 'not-installed'
    | 'unverified'
    | 'superseded'
    | 'failed'
    | 'off';
  verdicts: Array<{
    requirement: string;
    verdict: string;
    in_work_item: boolean;
    regressed: boolean;
  }>;
  failures: Array<{
    requirement: string;
    /** Not given for held-back checks. */
    result: string | null;
    held_back: boolean;
    message: string | null;
  }>;
}

export interface RunnerApi {
  start(
    repositoryId: string,
    pullRequest: { number: number; draft: boolean; body: string | null } | null,
  ): Promise<StartedRun>;
  report(runId: string, results: RunnerResult[]): Promise<RunOutcome>;
}

/**
 * Talks to Trueline as the pipeline job. A fresh identity token is asked of
 * GitHub for each call: a token lasts only a few minutes and a run can take
 * longer.
 */
export function createRunnerApi(
  baseUrl: string,
  env: Record<string, string | undefined> = process.env,
): RunnerApi {
  const url = baseUrl.replace(/\/+$/, '');

  async function identityToken() {
    const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
    const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;

    if (!requestUrl || !requestToken) {
      throw new Error(
        'No identity token is available. The calling workflow needs "permissions: id-token: write".',
      );
    }

    const response = await fetch(
      `${requestUrl}&audience=${encodeURIComponent(url)}`,
      { headers: { Authorization: `Bearer ${requestToken}` } },
    );

    if (!response.ok) {
      throw new Error(`GitHub refused an identity token (${response.status})`);
    }

    return ((await response.json()) as { value: string }).value;
  }

  async function post<T>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${url}${path}`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${await identityToken()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const detail = await response
        .json()
        .then((json) => (json as { error?: string }).error)
        .catch(() => undefined);

      throw new Error(
        `Trueline answered ${response.status}${detail ? ` (${detail})` : ''} to ${path}`,
      );
    }

    return (await response.json()) as T;
  }

  return {
    start: (repositoryId, pullRequest) =>
      post('/api/v1/runner/runs', {
        repository_id: repositoryId,
        pull_request: pullRequest,
      }),
    report: (runId, results) =>
      post(`/api/v1/runner/runs/${runId}/results`, { results }),
  };
}
