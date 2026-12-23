import { BRIDGE_DIR, type Language, RESULT_MARKER } from '../classify.ts';
import {
  type CheckGroup,
  type RunnerCheck,
  type RunnerResult,
  checkEnvironment,
  groupFailure,
  toResult,
} from './plan.ts';

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const IMAGES: Record<Language, string> = {
  python: process.env.TRUELINE_IMAGE_PYTHON ?? 'trueline-sandbox-python',
  typescript:
    process.env.TRUELINE_IMAGE_TYPESCRIPT ?? 'trueline-sandbox-typescript',
};

const INSTALL_TIMEOUT_MS = 10 * 60_000;
const CHECK_TIMEOUT_MS = 120_000;
const SUBJECT = '/work/subject';

/** Where the runner's own test tools are on the pipeline machine. */
export interface HostTools {
  /** A directory with pytest and hypothesis, for PYTHONPATH. */
  pythonPath: string;
  /** A node_modules with vitest and fast-check. */
  nodeModules: string;
}

/**
 * Runs the checks of one group. The code under test goes into a container
 * and never runs on the pipeline machine. The checks stay on the machine
 * and never enter the container: they reach the code only through the
 * bridge, over `docker exec`.
 *
 * The container gets the network while it installs the code's dependencies
 * and loses it before the first check runs.
 */
export async function runGroup(
  group: CheckGroup,
  workspace: string,
  tools: HostTools,
  log: (line: string) => void,
): Promise<RunnerResult[]> {
  const source = join(workspace, group.path);

  if (!existsSync(source)) {
    return groupFailure(group, 'not_found', `No directory ${group.path}`);
  }

  const container = (
    await docker([
      'run',
      '--detach',
      '--rm',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--pids-limit=512',
      '--memory=2g',
      '--cpus=2',
      // no variable of the pipeline reaches the code under test
      '--env=HOME=/tmp/home',
      '--tmpfs=/tmp:exec,size=1g',
      IMAGES[group.language],
      'sleep',
      'infinity',
    ])
  ).stdout.trim();

  const scratch = await mkdtemp(join(tmpdir(), 'trueline-checks-'));

  try {
    // a copy, so the code cannot change the checkout on the machine
    await copyInto(source, container);

    const install = await docker(
      [
        'exec',
        '--workdir',
        SUBJECT,
        container,
        'sh',
        '-c',
        installCommand(group.language),
      ],
      INSTALL_TIMEOUT_MS,
    ).catch((error: { stdout?: string; stderr?: string }) => {
      log(`dependency install failed in ${group.path || '.'}`);
      log(`${error.stdout ?? ''}${error.stderr ?? ''}`.slice(-2000));

      return null;
    });

    await docker(['network', 'disconnect', 'bridge', container]);

    if (!install) {
      return groupFailure(
        group,
        'error',
        'Dependencies could not be installed',
      );
    }

    const results: RunnerResult[] = [];

    for (const check of group.checks) {
      results.push(
        await runCheck(check, group.language, container, scratch, tools),
      );
    }

    return results;
  } finally {
    await docker(['rm', '--force', container]).catch(() => undefined);
    await rm(scratch, { recursive: true, force: true });
  }
}

export function installCommand(language: Language) {
  // install scripts run here, inside the container, with nothing to steal
  return language === 'python'
    ? 'if [ -f requirements.txt ]; then pip install --quiet --user --no-warn-script-location -r requirements.txt; fi'
    : 'if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; elif [ -f package.json ]; then npm install --no-audit --no-fund; fi';
}

export function bridgeCommand(language: Language, container: string) {
  const server =
    language === 'python'
      ? ['python3', '/opt/trueline/python/server.py']
      : [
          'node',
          '--import',
          '/opt/deps/node_modules/tsx/dist/loader.mjs',
          '/opt/trueline/node/server.mjs',
        ];

  return [
    'docker',
    'exec',
    '--interactive',
    '--workdir',
    SUBJECT,
    container,
    ...server,
  ];
}

async function runCheck(
  check: RunnerCheck,
  language: Language,
  container: string,
  scratch: string,
  tools: HostTools,
): Promise<RunnerResult> {
  // each check alone in its own directory, outside the checkout
  const directory = join(scratch, check.check_id);
  const file = join(directory, check.test_path!);

  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, check.code!);

  const bridge = new URL('.', BRIDGE_DIR).pathname;

  const environment = checkEnvironment(process.env, {
    TRUELINE_BRIDGE_CMD: JSON.stringify(bridgeCommand(language, container)),
    TRUELINE_SUBJECT_DIR: directory,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: `${bridge}python:${tools.pythonPath}`,
  });

  let command: string;

  if (language === 'python') {
    command = `python3 -m pytest -q -x -p no:cacheprovider -p trueline_pytest '${check.test_path}'`;
  } else {
    await symlink(tools.nodeModules, join(directory, 'node_modules'));

    command =
      `node_modules/.bin/vitest run --reporter=json --outputFile=result.trueline.json '${check.test_path}' >log.trueline.txt 2>&1; ` +
      `code=$?; cat log.trueline.txt; echo '${RESULT_MARKER}'; cat result.trueline.json 2>/dev/null; exit $code`;
  }

  const started = performance.now();

  const { code, output } = await new Promise<{ code: number; output: string }>(
    (resolve) => {
      const child = spawn('sh', ['-c', command], {
        cwd: directory,
        env: environment,
        stdio: ['ignore', 'pipe', 'pipe'],
        // its own process group, so a timeout stops the test program and
        // its bridge too, not only the shell
        detached: true,
      });

      let output = '';

      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));

      const timer = setTimeout(() => {
        try {
          process.kill(-child.pid!, 'SIGKILL');
        } catch {
          child.kill('SIGKILL');
        }
      }, CHECK_TIMEOUT_MS);

      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 124, output });
      });
    },
  );

  return toResult(check, language, code, output, performance.now() - started);
}

/**
 * Copy a directory into the container as the container's own user, so the
 * code can install into and write to its own directory. Links are copied as
 * links, never followed.
 */
function copyInto(source: string, container: string) {
  return new Promise<void>((resolve, reject) => {
    const pack = spawn('tar', ['-c', '-C', source, '--exclude=./.git', '.'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });

    const unpack = spawn(
      'docker',
      [
        'exec',
        '--interactive',
        container,
        'tar',
        '-x',
        '-C',
        SUBJECT,
        '--no-same-owner',
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );

    let errors = '';

    unpack.stderr.on('data', (chunk) => (errors += chunk));
    pack.stdout.pipe(unpack.stdin);
    unpack.stdin.on('error', () => undefined);

    const timer = setTimeout(() => {
      pack.kill('SIGKILL');
      unpack.kill('SIGKILL');
    }, 120_000);

    let packed: number | null = null;

    pack.on('close', (code) => (packed = code ?? 1));

    unpack.on('close', (code) => {
      clearTimeout(timer);

      if (code === 0 && packed === 0) {
        resolve();
      } else {
        reject(new Error(`Could not copy the code: ${errors.slice(-500)}`));
      }
    });
  });
}

function docker(args: string[], timeout = 120_000) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      'docker',
      args,
      { timeout, maxBuffer: 10_000_000 },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }));
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
  });
}
