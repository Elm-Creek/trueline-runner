# Trueline runner

Runs a repository's approved Trueline checks in its pipeline and reports the
results to Trueline.

```yaml
on:
  pull_request:
    # ready_for_review matters: a draft gets a dry run, and the real run
    # happens when the pull request is marked ready
    types: [opened, synchronize, reopened, ready_for_review]
  push:
    branches: [main]

jobs:
  trueline:
    permissions:
      contents: read
      id-token: write
    uses: Elm-Creek/trueline-runner/.github/workflows/verify.yml@main
    with:
      repository-id: <the id Trueline shows for this repository>
```

## What it does

1. Asks GitHub for the job's identity token and starts a run with Trueline,
   which answers with the checks to execute.
2. Copies the code under test into a container that has none of the
   pipeline's variables, lets it install its dependencies, then takes the
   network away.
3. Runs held-back checks against a separate copy of the code, so nothing the
   code learns from them can show up in a visible check's message.
4. Runs each check on the pipeline machine, in an environment without the
   pipeline's tokens. A check reaches the code only through the bridge in
   `bridge/`, over `docker exec`. No check file enters the container, and
   nothing from the repository runs on the pipeline machine.
5. Reports one result per check: the outcome, the check's own assertion
   message (nothing for a held-back check) and a hash of the log. The log
   stays in the pipeline.

The job succeeds only when a pull request run or a default-branch run passes
overall. A dry run (a draft pull request, or any other event) shows what the
visible checks found but never succeeds, because it never counts as a pass.

## Why results can be trusted

Trueline accepts a result only with GitHub's identity token for the job. The
token names the workflow file the job runs and its commit, so Trueline can
tell this workflow, at a version it has released, from any other workflow.
It also names the repository, the commit under test and the pipeline run,
and a result is accepted once per run.

## Limits for now

- The checks themselves are trusted: they come only from Trueline and were
  approved by the spec's owner. They run on the pipeline machine.

- Python and TypeScript.
- Python dependencies install from `requirements.txt`; Node dependencies
  from `package.json`.
- GitHub-hosted machines only.

This repository is generated from the Trueline source. Changes made here
directly are overwritten.
