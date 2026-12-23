import { createRunnerApi } from './api.ts';
import { createModelJudge } from './rubric.ts';
import { runOnce } from './run.ts';

import { appendFileSync, readFileSync } from 'node:fs';

/**
 * Entry point inside the Trueline workflow. Everything it needs comes from
 * the workflow's environment; nothing comes from the repository under test.
 */
const env = process.env;

function required(name: string) {
  const value = env[name];

  if (!value) {
    throw new Error(`${name} is not set`);
  }

  return value;
}

function pullRequest() {
  if (env.GITHUB_EVENT_NAME !== 'pull_request' || !env.GITHUB_EVENT_PATH) {
    return null;
  }

  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) as {
    pull_request?: { number: number; draft?: boolean; body?: string | null };
  };

  return event.pull_request
    ? {
        number: event.pull_request.number,
        draft: event.pull_request.draft ?? false,
        body: event.pull_request.body ?? null,
      }
    : null;
}

// The customer's model key, for rubric checks. Taken out of the environment
// so that no program this job starts can inherit it.
const modelKey = env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

const lines: string[] = [];

try {
  const { exitCode } = await runOnce({
    api: createRunnerApi(required('TRUELINE_URL')),
    repositoryId: required('TRUELINE_REPOSITORY_ID'),
    workspace: required('TRUELINE_WORKSPACE'),
    pullRequest: pullRequest(),
    tools: {
      pythonPath: required('TRUELINE_TOOLS_PYTHON'),
      nodeModules: required('TRUELINE_TOOLS_NODE_MODULES'),
    },
    judge: modelKey ? createModelJudge(modelKey) : null,
    log: (line) => {
      lines.push(line);
      console.info(line);
    },
  });

  process.exitCode = exitCode;
} catch (error) {
  // the pipeline fails when the run could not be judged
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
} finally {
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `### Trueline\n\n\`\`\`\n${lines.join('\n')}\n\`\`\`\n`,
    );
  }
}
