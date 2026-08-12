/** Small helpers shared by every route: errors, async wrapping, input validation. */

export class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export const badRequest = (msg, details) => new HttpError(400, msg, details);
export const notFound = (msg) => new HttpError(404, msg);
export const conflict = (msg, details) => new HttpError(409, msg, details);
export const unprocessable = (msg, details) => new HttpError(422, msg, details);

/** Wrap an async handler so rejections reach the error middleware. */
export const ah = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function asUuid(value, field) {
  if (typeof value !== "string" || !UUID_RE.test(value))
    throw badRequest(`"${field}" must be a valid player id`, { received: value });
  return value;
}

export function asName(value, field = "name") {
  if (typeof value !== "string") throw badRequest(`"${field}" must be a string`);
  const name = value.trim().replace(/\s+/g, " ");
  if (!name) throw badRequest(`"${field}" cannot be empty`);
  if (name.length > 60) throw badRequest(`"${field}" is too long (max 60 characters)`);
  return name;
}

/** Money in rupees: finite, non-negative by default, rounded to paise. */
export function asMoney(value, field, { min = 0, max = 9_999_999 } = {}) {
  const n = typeof value === "string" ? parseFloat(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n))
    throw badRequest(`"${field}" must be a number`, { received: value });
  if (n < min) throw badRequest(`"${field}" cannot be less than ${min}`, { received: n });
  if (n > max) throw badRequest(`"${field}" is unrealistically large`, { received: n });
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

export function asBool(value, field) {
  if (typeof value !== "boolean") throw badRequest(`"${field}" must be true or false`);
  return value;
}

export function asArray(value, field) {
  if (!Array.isArray(value)) throw badRequest(`"${field}" must be an array`);
  return value;
}
