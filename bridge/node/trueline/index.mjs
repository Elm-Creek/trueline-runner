// The client a check imports to reach the code under test.
//
//   import { subject, value, SubjectError } from 'trueline';
//
//   const cart = subject('./cart');                 // a module of the code under test
//   expect(await cart.cartTotal([])).toBe(0);       // call a function
//   const basket = await cart.Basket.new();         // an object that stays in the sandbox
//   await basket.add(250, 2);                       // call a method on it
//   expect(await value(basket.total)).toBe(500);    // read a property
//
// The code under test runs in another process, inside the sandbox. Every
// call is asynchronous. Arguments and results cross as JSON; a result that
// is not plain data stays in the sandbox and comes back as a remote object.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

// Make fast-check say why a property failed, so a failed assertion can be
// told from a crash in the report.
try {
  const fc = await import('fast-check');

  fc.configureGlobal({
    ...fc.readConfigureGlobal(),
    includeErrorInReport: true,
  });
} catch {
  // fast-check is not installed: nothing to configure
}

const callTimeout = () =>
  Number(process.env.TRUELINE_CALL_TIMEOUT ?? 20) * 1000;

export class SubjectError extends Error {
  constructor(type, message, bases = []) {
    super(`${type}: ${message}`);
    this.name = 'SubjectError';
    this.type = type;
    this.subjectMessage = message;
    this.bases = bases;
  }

  isA(name) {
    return name === this.type || this.bases.includes(name);
  }
}

export class SubjectNotFound extends Error {
  constructor(message) {
    super(`TRUELINE_SUBJECT_NOT_FOUND: ${message}`);
    this.name = 'SubjectNotFound';
  }
}

export class BridgeError extends Error {
  constructor(message) {
    super(`TRUELINE_BRIDGE_ERROR: ${message}`);
    this.name = 'BridgeError';
  }
}

const REMOTE = Symbol('trueline.remote');

let child = null;
let nextId = 0;
const pending = new Map();

function failAll(message) {
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer);
    reject(new BridgeError(message));
  }

  pending.clear();
}

function stop() {
  if (child) {
    child.kill('SIGKILL');
    child = null;
  }
}

function start() {
  const command = process.env.TRUELINE_BRIDGE_CMD;

  if (!command) {
    throw new BridgeError('TRUELINE_BRIDGE_CMD is not set');
  }

  const [program, ...args] = JSON.parse(command);

  const started = spawn(program, args, {
    cwd: process.env.TRUELINE_SUBJECT_DIR || undefined,
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  child = started;

  // do not keep the test runner alive for the sake of the bridge
  started.unref();
  started.stdin.unref?.();
  started.stdout.unref?.();

  // a server that was stopped on purpose must not fail the next one's requests
  started.on('error', (error) => {
    if (child !== started) return;

    child = null;
    failAll(`The code under test could not be started: ${error.message}`);
  });

  started.on('exit', () => {
    if (child !== started) return;

    child = null;
    failAll('The code under test stopped running');
  });

  started.stdin.on('error', () => {});

  createInterface({ input: started.stdout, crlfDelay: Infinity }).on(
    'line',
    (line) => {
      let response;

      try {
        response = JSON.parse(line);
      } catch {
        return;
      }

      // anything that is not the answer to a waiting request is noise
      const waiting = child === started ? pending.get(response?.id) : null;

      if (!waiting) return;

      pending.delete(response.id);
      clearTimeout(waiting.timer);
      waiting.resolve(response);
    },
  );

  process.once('exit', stop);
}

async function request(op, target, path = [], args = []) {
  if (!child) start();

  const id = ++nextId;
  const message = JSON.stringify({ id, op, target, path, args: encode(args) });

  const response = await new Promise((resolve, reject) => {
    const timeout = callTimeout();

    const timer = setTimeout(() => {
      pending.delete(id);
      stop();
      reject(
        new BridgeError(
          `The code under test did not answer within ${timeout / 1000} seconds`,
        ),
      );
    }, timeout);

    pending.set(id, { resolve, reject, timer });
    child.stdin.write(message + '\n');
  });

  if (response.ok) {
    return decode(response.value);
  }

  const text = String(response.message ?? '');

  if (response.kind === 'raised') {
    throw new SubjectError(
      String(response.type ?? 'Error'),
      text,
      response.bases ?? [],
    );
  }

  if (response.kind === 'not_found') {
    throw new SubjectNotFound(text);
  }

  throw new BridgeError(`${response.type ?? 'Error'}: ${text}`);
}

function remote(target, path = []) {
  // a function target, so the proxy can be called
  return new Proxy(function () {}, {
    get(_, name) {
      if (name === REMOTE) return { target, path };

      // awaiting a remote must not call into the code under test
      if (typeof name === 'symbol' || name === 'then' || name === 'toJSON') {
        return undefined;
      }

      if (name === 'new') {
        return (...args) => request('new', target, path, args);
      }

      return remote(target, [...path, name]);
    },
    apply(_, __, args) {
      return request('call', target, path, args);
    },
    set() {
      throw new TypeError(
        'A remote object cannot be changed from a check; call one of its methods',
      );
    },
  });
}

export function subject(module) {
  return remote({ module });
}

export async function value(item) {
  const info = typeof item === 'function' ? item[REMOTE] : undefined;

  return info ? request('get', info.target, info.path) : item;
}

function encode(item) {
  if (typeof item === 'function') {
    const info = item[REMOTE];

    if (!info || !('handle' in info.target) || info.path.length > 0) {
      throw new TypeError(
        'Only a remote object can be passed back to the code under test, not a function',
      );
    }

    return { $t: 'handle', id: info.target.handle };
  }

  if (item === null || typeof item === 'boolean' || typeof item === 'string') {
    return item;
  }

  if (item === undefined) return { $t: 'undefined' };

  if (typeof item === 'number') {
    if (Number.isNaN(item)) return { $t: 'float', v: 'nan' };
    if (!Number.isFinite(item))
      return { $t: 'float', v: item > 0 ? 'inf' : '-inf' };

    return item;
  }

  if (typeof item === 'bigint') return { $t: 'bigint', v: item.toString() };

  if (Array.isArray(item)) return item.map(encode);

  const prototype = Object.getPrototypeOf(item);

  if (prototype === Object.prototype || prototype === null) {
    const encoded = Object.fromEntries(
      Object.entries(item).map(([key, part]) => [key, encode(part)]),
    );

    return '$t' in item ? { $t: 'dict', v: encoded } : encoded;
  }

  throw new TypeError(
    `A ${item.constructor?.name ?? typeof item} cannot be passed to the code under test; pass plain data or a remote object`,
  );
}

function decode(item) {
  if (Array.isArray(item)) return item.map(decode);

  if (item !== null && typeof item === 'object') {
    switch (item.$t) {
      case 'handle':
        return remote({ handle: item.id });
      case 'float':
        return item.v === 'nan' ? NaN : item.v === 'inf' ? Infinity : -Infinity;
      case 'bigint':
        return BigInt(item.v);
      case 'undefined':
        return undefined;
      case 'dict':
        return Object.fromEntries(
          Object.entries(item.v).map(([key, part]) => [key, decode(part)]),
        );
      default:
        return Object.fromEntries(
          Object.entries(item).map(([key, part]) => [key, decode(part)]),
        );
    }
  }

  return item;
}
