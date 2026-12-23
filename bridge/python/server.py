"""Runs inside the sandbox and answers a check's calls into the code under test.

One JSON request per line on stdin, one JSON response per line on stdout.
Nothing here is secret: the code under test shares this process and may read
it. It gains nothing by doing so, because all this process can do is answer
calls, which is what the code is being judged on.
"""
import importlib
import json
import math
import os
import sys

# The protocol owns the real stdout. Anything the code under test prints
# goes to stderr, so it cannot break the stream by accident.
_out = os.fdopen(os.dup(1), "w", buffering=1)
os.dup2(2, 1)
sys.stdout = sys.stderr

sys.path.insert(0, os.getcwd())

_handles = {}
_next_handle = 0

_MISSING = object()


class _NotFound(Exception):
    pass


def _encode(value, depth=0):
    global _next_handle

    if depth > 50:
        raise ValueError("The value is nested too deeply to return")

    if value is None or isinstance(value, (bool, str)):
        return value

    if isinstance(value, int):
        return value if -(2**53) <= value <= 2**53 else {"$t": "bigint", "v": str(value)}

    if isinstance(value, float):
        if math.isnan(value):
            return {"$t": "float", "v": "nan"}
        if math.isinf(value):
            return {"$t": "float", "v": "inf" if value > 0 else "-inf"}
        return value

    if type(value) in (list, tuple):
        return [_encode(item, depth + 1) for item in value]

    if type(value) is dict and all(type(key) is str for key in value):
        encoded = {key: _encode(item, depth + 1) for key, item in value.items()}
        return {"$t": "dict", "v": encoded} if "$t" in value else encoded

    # anything else stays here, and the check holds a handle to it
    _next_handle += 1
    _handles[_next_handle] = value

    return {"$t": "handle", "id": _next_handle, "type": type(value).__name__}


def _decode(value):
    if isinstance(value, list):
        return [_decode(item) for item in value]

    if isinstance(value, dict):
        tag = value.get("$t")

        if tag == "handle":
            return _handles[value["id"]]
        if tag == "float":
            return float(value["v"])
        if tag == "bigint":
            return int(value["v"])
        if tag == "dict":
            return {key: _decode(item) for key, item in value["v"].items()}
        if tag == "undefined":
            return None

        return {key: _decode(item) for key, item in value.items()}

    return value


def _resolve(target, path):
    if "handle" in target:
        if target["handle"] not in _handles:
            raise _NotFound("The object is no longer held by the sandbox")
        current = _handles[target["handle"]]
    else:
        name = target["module"]
        try:
            current = importlib.import_module(name)
        except ModuleNotFoundError as error:
            # a module the code under test itself fails to import is its bug
            if error.name == name or name.startswith(f"{error.name}."):
                raise _NotFound(f"No module named '{name}' in the code under test")
            raise

    for name in path:
        current = getattr(current, name, _MISSING)
        if current is _MISSING:
            raise _NotFound(f"'{name}' was not found in the code under test")

    return current


def _answer(request):
    op = request["op"]

    if op == "release":
        _handles.pop(request["target"]["handle"], None)
        return None

    try:
        found = _resolve(request["target"], request.get("path", []))
    except _NotFound as error:
        return {"ok": False, "kind": "not_found", "type": "NotFound", "message": str(error)}
    except BaseException as error:  # raised while importing the code under test
        return _raised(error)

    if op == "get":
        return {"ok": True, "value": _encode(found)}

    try:
        args = _decode(request.get("args", []))
        kwargs = _decode(request.get("kwargs", {}))
    except Exception as error:
        return {"ok": False, "kind": "bridge", "type": type(error).__name__, "message": str(error)}

    try:
        result = found(*args, **kwargs)
    except BaseException as error:
        if isinstance(error, (KeyboardInterrupt, GeneratorExit)):
            raise
        return _raised(error)

    return {"ok": True, "value": _encode(result)}


def _raised(error):
    return {
        "ok": False,
        "kind": "raised",
        "type": type(error).__name__,
        "bases": [base.__name__ for base in type(error).__mro__[1:-1]],
        "message": str(error)[:2000],
    }


def main():
    for line in sys.stdin:
        line = line.strip()

        if not line:
            continue

        try:
            request = json.loads(line)
        except ValueError:
            continue

        try:
            response = _answer(request)
        except Exception as error:
            response = {"ok": False, "kind": "bridge", "type": type(error).__name__, "message": str(error)[:2000]}

        if response is None:
            response = {"ok": True, "value": None}

        response["id"] = request.get("id")

        try:
            text = json.dumps(response, allow_nan=False)
        except Exception as error:
            text = json.dumps({
                "id": request.get("id"), "ok": False, "kind": "bridge",
                "type": type(error).__name__, "message": str(error)[:2000],
            })

        _out.write(text + "\n")
        _out.flush()


if __name__ == "__main__":
    main()
