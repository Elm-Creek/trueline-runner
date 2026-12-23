"""The client a check imports to reach the code under test.

    from trueline import subject, value, SubjectError

    cart = subject("cart")              # a module of the code under test
    assert cart.cart_total([]) == 0     # call a function
    basket = cart.Basket()              # an object that stays in the sandbox
    basket.add(250, 2)                  # call a method on it
    assert value(basket.total) == 500   # read an attribute

The code under test runs in another process, inside the sandbox. Arguments
and results cross as JSON, so a tuple arrives as a list. A result that is
not plain data stays in the sandbox and comes back as a remote object.
"""
import atexit
import json
import math
import os
import queue
import subprocess
import threading

__all__ = ["subject", "value", "SubjectError", "SubjectNotFound", "BridgeError", "Remote"]

CALL_TIMEOUT = float(os.environ.get("TRUELINE_CALL_TIMEOUT", "20"))


class SubjectError(Exception):
    """The code under test raised an exception.

    `type` is the exception's class name, `bases` the names of its base
    classes, and `message` its text.
    """

    def __init__(self, type, message, bases=()):
        super().__init__(f"{type}: {message}")
        self.type = type
        self.message = message
        self.bases = list(bases)

    def is_a(self, name):
        """Whether the exception is of the named class or one of its subclasses."""
        return name == self.type or name in self.bases


class SubjectNotFound(Exception):
    """TRUELINE_SUBJECT_NOT_FOUND: the code under test has no such module, function or attribute."""

    def __init__(self, message):
        super().__init__(f"TRUELINE_SUBJECT_NOT_FOUND: {message}")


class BridgeError(Exception):
    """TRUELINE_BRIDGE_ERROR: the check could not reach the code under test."""

    def __init__(self, message):
        super().__init__(f"TRUELINE_BRIDGE_ERROR: {message}")


class _Connection:
    def __init__(self):
        self._process = None
        self._lines = queue.Queue()
        self._next_id = 0
        self._lock = threading.Lock()

    def _start(self):
        command = os.environ.get("TRUELINE_BRIDGE_CMD")

        if not command:
            raise BridgeError("TRUELINE_BRIDGE_CMD is not set")

        self._process = subprocess.Popen(
            json.loads(command),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            cwd=os.environ.get("TRUELINE_SUBJECT_DIR") or None,
            text=True,
            bufsize=1,
        )

        threading.Thread(target=self._read, args=(self._process,), daemon=True).start()
        atexit.register(self.close)

    def _read(self, process):
        for line in process.stdout:
            self._lines.put(line)

        self._lines.put(None)

    def close(self):
        if self._process and self._process.poll() is None:
            self._process.kill()

        self._process = None

    def request(self, op, target, path=(), args=(), kwargs=None):
        with self._lock:
            if self._process is None:
                self._start()

            self._next_id += 1
            request_id = self._next_id

            message = {
                "id": request_id, "op": op, "target": target, "path": list(path),
                "args": _encode(list(args)), "kwargs": _encode(dict(kwargs or {})),
            }

            try:
                self._process.stdin.write(json.dumps(message, allow_nan=False) + "\n")
                self._process.stdin.flush()
            except (BrokenPipeError, OSError):
                self.close()
                raise BridgeError("The code under test stopped running")

            while True:
                try:
                    line = self._lines.get(timeout=CALL_TIMEOUT)
                except queue.Empty:
                    self.close()
                    self._lines = queue.Queue()
                    raise BridgeError(f"The code under test did not answer within {CALL_TIMEOUT:g} seconds")

                if line is None:
                    self.close()
                    self._lines = queue.Queue()
                    raise BridgeError("The code under test stopped running")

                try:
                    response = json.loads(line)
                except ValueError:
                    continue

                # anything that is not the answer to this request is noise
                if isinstance(response, dict) and response.get("id") == request_id:
                    break

        if response.get("ok"):
            return _decode(response.get("value"))

        kind = response.get("kind")
        message = str(response.get("message", ""))

        if kind == "raised":
            raise SubjectError(str(response.get("type", "Exception")), message, response.get("bases") or ())
        if kind == "not_found":
            raise SubjectNotFound(message)

        raise BridgeError(f"{response.get('type', 'Error')}: {message}")


_connection = _Connection()


class Remote:
    """Something in the code under test: a module, a function, an object or an attribute.

    Calling it calls it in the sandbox. Reading an attribute gives another
    Remote; use value() to fetch what it holds.
    """

    __slots__ = ("_target", "_path", "_type")

    def __init__(self, target, path=(), type_name=None):
        object.__setattr__(self, "_target", target)
        object.__setattr__(self, "_path", tuple(path))
        object.__setattr__(self, "_type", type_name)

    def __getattr__(self, name):
        if name.startswith("__") and name.endswith("__"):
            raise AttributeError(name)

        return Remote(self._target, self._path + (name,))

    def __setattr__(self, name, new_value):
        raise TypeError("A remote object cannot be changed from a check; call one of its methods")

    def __call__(self, *args, **kwargs):
        return _connection.request("call", self._target, self._path, args, kwargs)

    def __repr__(self):
        where = self._target.get("module") or f"<{self._type or 'object'}>"
        return "Remote(" + ".".join((where,) + self._path) + ")"

    def __eq__(self, other):
        raise TypeError("Compare value(remote), not the remote object itself")

    __hash__ = None

    def __bool__(self):
        raise TypeError("Use value(remote) to read what a remote object holds")


def subject(module):
    """A module of the code under test, by its import name, such as "cart" or "shop.cart"."""
    return Remote({"module": module})


def value(remote):
    """Fetch what a remote attribute or object holds, as plain data where it is plain data."""
    if not isinstance(remote, Remote):
        return remote

    return _connection.request("get", remote._target, remote._path)


def _encode(item):
    if isinstance(item, Remote):
        if "handle" not in item._target or item._path:
            raise TypeError("Only a remote object can be passed back to the code under test")
        return {"$t": "handle", "id": item._target["handle"]}

    if item is None or isinstance(item, (bool, str)):
        return item

    if isinstance(item, int):
        return item if -(2**53) <= item <= 2**53 else {"$t": "bigint", "v": str(item)}

    if isinstance(item, float):
        if math.isnan(item):
            return {"$t": "float", "v": "nan"}
        if math.isinf(item):
            return {"$t": "float", "v": "inf" if item > 0 else "-inf"}
        return item

    if isinstance(item, (list, tuple)):
        return [_encode(part) for part in item]

    if isinstance(item, dict):
        if not all(isinstance(key, str) for key in item):
            raise TypeError("A dict passed to the code under test must have string keys")
        encoded = {key: _encode(part) for key, part in item.items()}
        return {"$t": "dict", "v": encoded} if "$t" in item else encoded

    raise TypeError(
        f"A {type(item).__name__} cannot be passed to the code under test; pass plain data "
        "(None, bool, int, float, str, list, dict with string keys) or a remote object"
    )


def _decode(item):
    if isinstance(item, list):
        return [_decode(part) for part in item]

    if isinstance(item, dict):
        tag = item.get("$t")

        if tag == "handle":
            return Remote({"handle": item["id"]}, (), item.get("type"))
        if tag == "float":
            return float(item["v"])
        if tag == "bigint":
            return int(item["v"])
        if tag == "dict":
            return {key: _decode(part) for key, part in item["v"].items()}
        if tag == "undefined":
            return None

        return {key: _decode(part) for key, part in item.items()}

    return item
