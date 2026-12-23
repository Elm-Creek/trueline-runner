/**
 * Something in the code under test: a module, a function, an object or a
 * property. Calling it calls it in the sandbox and resolves to the result.
 * `.new(...)` constructs. Use `value()` to read what a property holds.
 */
export interface Remote {
  (...args: any[]): Promise<any>;
  new: (...args: any[]) => Promise<any>;
  [name: string]: Remote;
}

/** The code under test threw. `name` is the error's name, `bases` its parent classes. */
export class SubjectError extends Error {
  type: string;
  bases: string[];
  subjectMessage: string;
  isA(name: string): boolean;
}

/** The code under test has no such module, function or property. */
export class SubjectNotFound extends Error {}

/** The check could not reach the code under test. */
export class BridgeError extends Error {}

/** A module of the code under test, by a path relative to its root, such as "./cart". */
export function subject(module: string): Remote;

/** Fetch what a remote property or object holds. */
export function value(remote: unknown): Promise<any>;
