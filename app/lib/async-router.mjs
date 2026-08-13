// Express 4 does not catch rejections from an async handler: the promise rejects, no
// error reaches the error middleware, and the request hangs until the client times out.
// Wrapping each handler turns that into an ordinary next(err).
//
// Express 5 fixes this natively. When this moves to 5, delete the file and use Router().

import { Router } from 'express';

const METHODS = ['get', 'post', 'put', 'patch', 'delete', 'all'];

export function asyncRouter() {
  const router = Router();
  for (const method of METHODS) {
    const original = router[method].bind(router);
    router[method] = (path, ...handlers) =>
      original(path, ...handlers.map(wrap));
  }
  return router;
}

function wrap(handler) {
  // Error-handling middleware is identified by arity, so a 4-arg handler must keep its
  // shape or Express stops treating it as an error handler.
  if (typeof handler !== 'function' || handler.length === 4) return handler;
  return (req, res, next) => {
    try {
      Promise.resolve(handler(req, res, next)).catch(next);
    } catch (err) {
      next(err);
    }
  };
}

/** Throw this for an expected failure; the error middleware turns it into a JSON body. */
export class HttpError extends Error {
  constructor(status, message, detail) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

export const badRequest = (msg, detail) => new HttpError(400, msg, detail);
export const forbidden = (msg = 'Not allowed') => new HttpError(403, msg);
export const notFound = (msg = 'Not found') => new HttpError(404, msg);
