export class DomainError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'DomainError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message, details) =>
  new DomainError(400, 'BAD_REQUEST', message, details);

export const unauthorized = (message = '需要登录身份') =>
  new DomainError(401, 'UNAUTHORIZED', message);

export const forbidden = (message, details) =>
  new DomainError(403, 'FORBIDDEN', message, details);

export const notFound = (message, details) =>
  new DomainError(404, 'NOT_FOUND', message, details);

export const conflict = (message, details) =>
  new DomainError(409, 'CONFLICT', message, details);

export const unprocessable = (message, details) =>
  new DomainError(422, 'UNPROCESSABLE', message, details);
