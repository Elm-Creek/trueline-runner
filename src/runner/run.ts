import type { RunOutcome, RunnerApi } from './api.ts';
import { type HostTools, runGroup } from './container.ts';
import { type RunnerResult, groupChecks, groupFailure } from './plan.ts';
import { type Judge, judgeRubric } from './rubric.ts';

export interface RunnerInput {
  api: RunnerApi;
  repositoryId: string;
  /** The checkout of the commit under test. */
  workspace: string;
  pullRequest: { number: number; draft: boolean; body: string | null } | null;
  tools: HostTools;
  /** Judges rubric checks; null when the pipeline has no model key. */
  judge: Judge | null;
  log: (line: string) => void;
}

/**
 * One run, start to finish. Returns the process exit code: 0 only when a
 * gated or baseline run passes overall.
 */
export async function runOnce(input: RunnerInput) {
  const { api, log } = input;

  const started = await api.start(input.repositoryId, input.pullRequest);
  const rubrics = started.checks.filter((check) => check.rubric);

  const { groups, unrunnable } = groupChecks(
    started.checks.filter((check) => !check.rubric),
  );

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

  if (started.run.held_back_paused) {
    log(
      'This pull request reached the limit of held-back fails. Held-back checks do not run, and the run cannot pass, until a reviewer releases it in Trueline.',
    );
  }

  const results: RunnerResult[] = [...unrunnable];

  for (const group of groups) {
    try {
      results.push(
        ...(await runGroup(group, input.workspace, input.tools, log)),
      );
    } catch (error) {
      // one group that could not run must not lose the results of the others
      log(
        `Could not run the checks in ${group.path || '.'}: ${error instanceof Error ? error.message : error}`,
      );

      results.push(
        ...groupFailure(group, 'error', 'The runner could not run this check'),
      );
    }
  }

  // read-only: the model is shown files, and nothing from them runs
  for (const check of rubrics) {
    results.push(await judgeRubric(check, input.workspace, input.judge));
  }

  const outcome = await api.report(
    started.run.id,
    // strict evidence: nothing the code under test wrote leaves the pipeline
    started.run.strict ? results.map(withoutMessage) : results,
  );

  for (const line of summary(outcome)) {
    log(line);
  }

  // Only a pass is a success. A dry run has no overall result, and a green
  // job for one could be mistaken for a pull request that passed.
  //
  // Nor is a pass whose check could not be posted: the pull request would
  // wait on it with nothing red to show why. Running the job again posts it.
  return {
    outcome,
    exitCode: outcome.overall === 'pass' && outcome.check !== 'failed' ? 0 : 1,
  };
}

export function withoutMessage(result: RunnerResult): RunnerResult {
  return { ...result, message: null };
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
        ? `${failure.requirement}: a held-back check did not pass`
        : `${failure.requirement}: ${failure.result}${failure.message ? `\n${failure.message}` : ''}`,
    );
  }

  lines.push(
    outcome.kind === 'dry'
      ? 'Dry run: visible checks only. A dry run never counts as a pass, so this job does not succeed.'
      : `Overall: ${outcome.overall}`,
  );

  if (outcome.check === 'not-installed') {
    lines.push(
      'The Trueline GitHub App is not installed on this repository, so no Trueline check was posted on the commit.',
    );
  } else if (outcome.check === 'unverified') {
    lines.push(
      "No Trueline check was posted on the commit: Trueline has not yet seen a run on this repository's default branch that names this repository id, or another Trueline account already speaks for the repository.",
    );
  } else if (outcome.check === 'superseded') {
    lines.push(
      'No Trueline check was posted on the commit: a newer pipeline run of this pull request exists.',
    );
  } else if (outcome.check === 'failed') {
    lines.push(
      'Trueline recorded this run but could not post its check on the commit. Run the job again to post it.',
    );
  }

  return lines;
}
