import type { RunOutcome, RunnerApi } from './api.ts';
import { type HostTools, runGroup } from './container.ts';
import { type RunnerResult, groupChecks } from './plan.ts';

export interface RunnerInput {
  api: RunnerApi;
  repositoryId: string;
  /** The checkout of the commit under test. */
  workspace: string;
  pullRequest: { number: number; draft: boolean; body: string | null } | null;
  tools: HostTools;
  log: (line: string) => void;
}

/**
 * One run, start to finish. Returns the process exit code: 1 only when a
 * gated or baseline run fails overall. A dry run never fails the pipeline.
 */
export async function runOnce(input: RunnerInput) {
  const { api, log } = input;

  const started = await api.start(input.repositoryId, input.pullRequest);
  const { groups, unrunnable } = groupChecks(started.checks);

  log(
    `Trueline ${started.run.kind} run ${started.run.id}: ${started.checks.length} checks`,
  );

  if (started.run.work_item) {
    log(
      `Work item ${started.run.work_item.number} "${started.run.work_item.name}": ${started.run.work_item.requirements.join(', ')}`,
    );
  } else if (started.run.kind === 'gated') {
    log(`No usable work item (${started.run.note ?? 'none named'})`);
  }

  const results: RunnerResult[] = [...unrunnable];

  for (const group of groups) {
    results.push(...(await runGroup(group, input.workspace, input.tools, log)));
  }

  const outcome = await api.report(started.run.id, results);

  for (const line of summary(outcome)) {
    log(line);
  }

  return { outcome, exitCode: outcome.overall === 'fail' ? 1 : 0 };
}

export function summary(outcome: RunOutcome) {
  const lines = outcome.verdicts.map(
    (verdict) =>
      `${verdict.requirement.padEnd(6)} ${verdict.verdict}` +
      (verdict.in_work_item ? '  (work item)' : '') +
      (verdict.regressed ? '  REGRESSED' : ''),
  );

  for (const failure of outcome.failures) {
    lines.push(
      failure.held_back
        ? `${failure.requirement}: a held-back check ${failure.result === 'failed' ? 'failed' : 'could not run'}`
        : `${failure.requirement}: ${failure.result}${failure.message ? `\n${failure.message}` : ''}`,
    );
  }

  lines.push(
    outcome.kind === 'dry'
      ? 'Dry run: visible checks only, no overall result.'
      : `Overall: ${outcome.overall}`,
  );

  return lines;
}
