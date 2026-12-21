export type Json = Record<string, unknown>;

type Check<T> = (value: unknown, where: string) => T;

export interface Shapes {
  object: Check<Json>;
  list: Check<Json[]>;
  text: Check<string>;
  wholeNumber: Check<number>;
  flag: Check<boolean>;
  optional: <T>(value: unknown, where: string, check: Check<T>) => T | null;
  wrongShape: (where: string, expected: string) => Error;
}

/** Checks for the parts of a JSON answer. `sender` is who sent it, for the error message. */
export function createShapes(sender: string): Shapes {
  const wrongShape = (where: string, expected: string): Error =>
    new Error(`${sender} sent an unexpected answer: ${where} is not ${expected}.`);
  const object: Check<Json> = (value, where) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw wrongShape(where, "an object");
    }
    return value as Json;
  };
  return {
    wrongShape,
    object,
    list(value, where) {
      if (!Array.isArray(value)) {
        throw wrongShape(where, "a list");
      }
      return value.map((item) => object(item, where));
    },
    text(value, where) {
      if (typeof value !== "string" || value === "") {
        throw wrongShape(where, "a text");
      }
      return value;
    },
    wholeNumber(value, where) {
      if (!Number.isSafeInteger(value) || (value as number) < 0) {
        throw wrongShape(where, "a whole number");
      }
      return value as number;
    },
    flag(value, where) {
      if (typeof value !== "boolean") {
        throw wrongShape(where, "true or false");
      }
      return value;
    },
    optional: (value, where, check) => (value === undefined || value === null ? null : check(value, where)),
  };
}
