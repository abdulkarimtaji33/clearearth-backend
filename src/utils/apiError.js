/**
 * Custom API Error Class
 */
const { StatusCodes } = require('http-status-codes');

class ApiError extends Error {
  constructor(message, statusCode = StatusCodes.INTERNAL_SERVER_ERROR, errors = null) {
    super(message);
    this.statusCode = statusCode;
    this.errors = errors;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }

  static badRequest(message = 'The request was not valid. Please check the details and try again.', errors = null) {
    return new ApiError(message, StatusCodes.BAD_REQUEST, errors);
  }

  static unauthorized(message = 'Please log in to continue.') {
    return new ApiError(message, StatusCodes.UNAUTHORIZED);
  }

  static forbidden(message = 'You do not have permission to do this.') {
    return new ApiError(message, StatusCodes.FORBIDDEN);
  }

  static notFound(message = 'The record you are looking for was not found. It may have been deleted.') {
    return new ApiError(message, StatusCodes.NOT_FOUND);
  }

  static conflict(message = 'This action conflicts with the current state of the record. Please refresh and try again.') {
    return new ApiError(message, StatusCodes.CONFLICT);
  }

  static validationError(message = 'Some fields are missing or invalid. Please review the form.', errors = null) {
    return new ApiError(message, StatusCodes.UNPROCESSABLE_ENTITY, errors);
  }

  static internalError(message = 'The server could not complete this request. Please try again.') {
    return new ApiError(message, StatusCodes.INTERNAL_SERVER_ERROR);
  }
}

module.exports = ApiError;
