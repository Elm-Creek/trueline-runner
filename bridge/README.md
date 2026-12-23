# The check bridge

A check never runs in the same process as the code it judges (PRD R24). The
code under test is loaded by a small server inside the sandbox; the check
runs outside and calls it through this bridge. Check files, held-back ones
included, never enter the sandbox, and the code under test cannot touch a
check or its result. All it can do is answer calls, which is what it is
being judged on.

- `python/server.py`, `node/server.mjs`: run inside the sandbox, in the
  directory of the code under test. They read one JSON request per line on
  stdin and write one JSON response per line on stdout.
- `python/trueline.py`, `node/trueline/`: the client a check imports. It
  starts the server with the command in `TRUELINE_BRIDGE_CMD` (a JSON array)
  in the directory `TRUELINE_SUBJECT_DIR`.

## Protocol

Request: `{"id", "op": "call" | "get" | "new" | "release", "target":
{"module": name} | {"handle": id}, "path": [names], "args", "kwargs"}`.

Response: `{"id", "ok": true, "value"}` or `{"id", "ok": false, "kind":
"raised" | "not_found" | "bridge", "type", "message"}`.

Values are JSON. What JSON cannot carry is tagged with `$t`: `handle` (an
object that stays in the sandbox), `float` (nan, inf, -inf), `undefined`,
`bigint`, and `dict` (a plain object that itself has a `$t` key).
