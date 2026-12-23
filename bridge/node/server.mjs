// Runs inside the sandbox and answers a check's calls into the code under
// test. One JSON request per line on stdin, one JSON response per line on
// stdout. Nothing here is secret: the code under test shares this process.
// It gains nothing by reading it, because all this process can do is answer
// calls, which is what the code is being judged on.
import { existsSync, statSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

// The protocol owns stdout. What the code under test prints goes to stderr.
const send = (text) => {
  try {
    writeSync(1, text + '\n');
  } catch {
    // the check has gone away
    process.exit(0);
  }
};

process.stdout.write = (chunk, encoding, callback) =>
  process.stderr.write(chunk, encoding, callback);

const handles = new Map();
const modules = new Map();
let nextHandle = 0;

class NotFound extends Error {}

const EXTENSIONS = ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs'];

function locate(name) {
  if (name.startsWith('.') || isAbsolute(name)) {
    const base = resolve(process.cwd(), name);

    for (const candidate of [
      ...EXTENSIONS.map((extension) => base + extension),
      ...EXTENSIONS.slice(1).map((extension) =>
        join(base, 'index' + extension),
      ),
    ]) {
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        return pathToFileURL(candidate).href;
      }
    }

    throw new NotFound(`No module '${name}' in the code under test`);
  }

  try {
    return pathToFileURL(
      createRequire(join(process.cwd(), 'noop.js')).resolve(name),
    ).href;
  } catch {
    throw new NotFound(`No module '${name}' in the code under test`);
  }
}

async function load(name) {
  if (!modules.has(name)) {
    modules.set(name, await import(locate(name)));
  }

  return modules.get(name);
}

function isPlainObject(value) {
  const prototype = Object.getPrototypeOf(value);

  return prototype === Object.prototype || prototype === null;
}

function encode(value, depth = 0) {
  if (depth > 50) {
    throw new Error('The value is nested too deeply to return');
  }

  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'string'
  ) {
    return value;
  }

  if (value === undefined) {
    return { $t: 'undefined' };
  }

  if (typeof value === 'number') {
    if (Number.isNaN(value)) return { $t: 'float', v: 'nan' };
    if (!Number.isFinite(value))
      return { $t: 'float', v: value > 0 ? 'inf' : '-inf' };

    return value;
  }

  if (typeof value === 'bigint') {
    return { $t: 'bigint', v: value.toString() };
  }

  if (Array.isArray(value)) {
    return Array.from(value, (item) => encode(item, depth + 1));
  }

  if (typeof value === 'object' && isPlainObject(value)) {
    const encoded = {};

    for (const key of Object.keys(value)) {
      encoded[key] = encode(value[key], depth + 1);
    }

    return '$t' in value ? { $t: 'dict', v: encoded } : encoded;
  }

  // anything else stays here, and the check holds a handle to it
  nextHandle += 1;
  handles.set(nextHandle, value);

  return {
    $t: 'handle',
    id: nextHandle,
    type:
      typeof value === 'function'
        ? 'function'
        : (value?.constructor?.name ?? 'object'),
  };
}

function decode(value) {
  if (Array.isArray(value)) {
    return value.map(decode);
  }

  if (value !== null && typeof value === 'object') {
    switch (value.$t) {
      case 'handle':
        return handles.get(value.id);
      case 'float':
        return value.v === 'nan'
          ? NaN
          : value.v === 'inf'
            ? Infinity
            : -Infinity;
      case 'bigint':
        return BigInt(value.v);
      case 'undefined':
        return undefined;
      case 'dict':
        return Object.fromEntries(
          Object.entries(value.v).map(([key, item]) => [key, decode(item)]),
        );
      default:
        return Object.fromEntries(
          Object.entries(value).map(([key, item]) => [key, decode(item)]),
        );
    }
  }

  return value;
}

async function resolveTarget(target, path) {
  let current;
  let owner;

  if ('handle' in target) {
    if (!handles.has(target.handle)) {
      throw new NotFound('The object is no longer held by the sandbox');
    }

    current = handles.get(target.handle);
  } else {
    current = await load(target.module);
  }

  for (const name of path) {
    if (
      current === null ||
      current === undefined ||
      !(name in Object(current))
    ) {
      throw new NotFound(`'${name}' was not found in the code under test`);
    }

    owner = current;
    current = current[name];
  }

  return { current, owner };
}

function raised(error) {
  const bases = [];

  for (
    let prototype = Object.getPrototypeOf(
      Object.getPrototypeOf(Object(error)) ?? null,
    );
    prototype && prototype !== Object.prototype;
    prototype = Object.getPrototypeOf(prototype)
  ) {
    if (prototype.constructor?.name) bases.push(prototype.constructor.name);
  }

  return {
    ok: false,
    kind: 'raised',
    type: error?.name ?? error?.constructor?.name ?? typeof error,
    bases,
    message: String(error?.message ?? error).slice(0, 2000),
  };
}

async function answer(request) {
  if (request.op === 'release') {
    handles.delete(request.target.handle);

    return { ok: true, value: null };
  }

  let found;

  try {
    found = await resolveTarget(request.target, request.path ?? []);
  } catch (error) {
    if (error instanceof NotFound) {
      return {
        ok: false,
        kind: 'not_found',
        type: 'NotFound',
        message: error.message,
      };
    }

    // thrown while loading the code under test
    return raised(error);
  }

  if (request.op === 'get') {
    return { ok: true, value: encode(found.current) };
  }

  if (typeof found.current !== 'function') {
    return {
      ok: false,
      kind: 'not_found',
      type: 'NotFound',
      message: `'${(request.path ?? []).join('.')}' is not a function in the code under test`,
    };
  }

  const args = decode(request.args ?? []);

  try {
    const result =
      request.op === 'new'
        ? new found.current(...args)
        : await found.current.apply(found.owner, args);

    return { ok: true, value: encode(result) };
  } catch (error) {
    return raised(error);
  }
}

const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of lines) {
  if (!line.trim()) continue;

  let request;

  try {
    request = JSON.parse(line);
  } catch {
    continue;
  }

  let response;

  try {
    response = await answer(request);
  } catch (error) {
    response = {
      ok: false,
      kind: 'bridge',
      type: error?.name ?? 'Error',
      message: String(error?.message ?? error).slice(0, 2000),
    };
  }

  send(JSON.stringify({ ...response, id: request.id }));
}
