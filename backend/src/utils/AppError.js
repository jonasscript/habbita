class AppError extends Error {
  constructor(message, statusCode, code, options = {}) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    this.headers = options.headers;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

module.exports = AppError;
