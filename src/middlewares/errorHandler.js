/**
 * Global Error Handler Middleware
 *
 * Every error ends up here and is turned into a plain-language message that
 * tells the user what went wrong and (where possible) what to do about it.
 * Technical details (SQL text, stack traces, table names) are logged on the
 * server only and never sent to the browser.
 */
const crypto = require('crypto');
const { StatusCodes } = require('http-status-codes');
const ApiError = require('../utils/apiError');
const ApiResponse = require('../utils/apiResponse');
const logger = require('../utils/logger');
const config = require('../config');
const { persistErrorLog } = require('../utils/persistErrorLog');
const {
  humanizeSequelizeValidationError,
  buildUserFriendlyMessage,
  humanizeField,
} = require('../utils/userFriendlyErrors');

const MAX_UPLOAD_MB = Math.round(Number(config?.upload?.maxFileSize || 10 * 1024 * 1024) / (1024 * 1024)) || 10;
const MAX_BODY_MB = 25; // keep in sync with express.json limit in app.js

const tableLabel = (t) =>
  t ? String(t).replace(/^tbl_/, '').replace(/_/g, ' ').trim() : '';
const singular = (t) => tableLabel(t).replace(/ies$/, 'y').replace(/(s|x|ch|sh)es$/, '$1').replace(/s$/, '');

/** Pull the column name out of a MySQL message like "... for column 'notes' at row 1". */
const columnFromSqlMessage = (msg) => {
  const m = String(msg || '').match(/column '([^']+)'/i) || String(msg || '').match(/Field '([^']+)'/i);
  return m ? m[1] : null;
};

/** Pull the referenced/child table out of a MySQL FK message. */
const tablesFromFkMessage = (msg) => {
  const s = String(msg || '');
  const child = s.match(/a foreign key constraint fails \(`[^`]+`\.`([^`]+)`/i);
  const parent = s.match(/REFERENCES `([^`]+)`/i);
  return { child: child ? child[1] : null, parent: parent ? parent[1] : null };
};

/**
 * Translate a SequelizeDatabaseError (raw MySQL error) into something readable.
 */
const mapDatabaseError = (err) => {
  const code = err.original?.code || err.parent?.code;
  const sqlMessage = err.original?.sqlMessage || err.parent?.sqlMessage || err.message;
  const column = columnFromSqlMessage(sqlMessage);
  const label = column ? humanizeField(column) : null;

  switch (code) {
    case 'ER_DATA_TOO_LONG':
      return ApiError.validationError(
        `${label || 'One of the values'} is too long. Please shorten it and try again.`,
        column ? [{ field: column, message: `${label} is too long. Please shorten it.` }] : null
      );
    case 'ER_WARN_DATA_OUT_OF_RANGE':
    case 'ER_DATA_OUT_OF_RANGE':
      return ApiError.validationError(
        `${label || 'A number'} is outside the allowed range. Please enter a smaller value.`,
        column ? [{ field: column, message: `${label} is outside the allowed range.` }] : null
      );
    case 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD':
    case 'ER_TRUNCATED_WRONG_VALUE':
    case 'ER_WRONG_VALUE_FOR_TYPE':
    case 'WARN_DATA_TRUNCATED':
      return ApiError.validationError(
        `${label || 'A value'} is not in a valid format. Please check it and try again.`,
        column ? [{ field: column, message: `${label} is not in a valid format.` }] : null
      );
    case 'ER_BAD_NULL_ERROR':
    case 'ER_NO_DEFAULT_FOR_FIELD':
      return ApiError.validationError(
        `${label || 'A required field'} is required.`,
        column ? [{ field: column, message: `${label} is required.` }] : null
      );
    case 'ER_LOCK_DEADLOCK':
    case 'ER_LOCK_WAIT_TIMEOUT':
      return new ApiError(
        'Another user is updating the same records right now. Please wait a moment and try again.',
        StatusCodes.CONFLICT
      );
    case 'ER_NO_REFERENCED_ROW_2': {
      const { parent } = tablesFromFkMessage(sqlMessage);
      return ApiError.badRequest(
        `The selected ${singular(parent) || 'related record'} no longer exists. Please refresh the page and choose it again.`
      );
    }
    case 'ER_ROW_IS_REFERENCED_2': {
      const { child } = tablesFromFkMessage(sqlMessage);
      return ApiError.conflict(
        `This record cannot be removed or changed because it is still used by ${tableLabel(child) || 'other records'}. Remove or reassign those first.`
      );
    }
    case 'ER_DUP_ENTRY':
      return ApiError.conflict('A record with the same details already exists.');
    case 'ER_NET_PACKET_TOO_LARGE':
      return new ApiError('The data you sent is too large to save.', StatusCodes.REQUEST_TOO_LONG);
    default:
      return null;
  }
};

const buildSupportRef = () => crypto.randomBytes(4).toString('hex').toUpperCase();

/**
 * Map any thrown error to an ApiError whose message is safe + helpful.
 * Returns null when the error is an unknown server fault.
 */
const normalizeError = (err) => {
  if (err instanceof ApiError) return err;

  switch (err.name) {
    case 'SequelizeValidationError': {
      const errors = err.errors.map((e) => ({
        field: e.path,
        message: humanizeSequelizeValidationError(e),
      }));
      return ApiError.validationError(buildUserFriendlyMessage('Validation failed', errors), errors);
    }

    case 'SequelizeUniqueConstraintError': {
      const fields = (err.errors || []).map((e) => e.path).filter(Boolean);
      const first = fields[0];
      const value = err.errors?.[0]?.value;
      if (fields.length > 1) {
        return ApiError.conflict(
          `A record with the same ${fields.map(humanizeField).join(' + ').toLowerCase()} already exists.`
        );
      }
      const shown = value !== undefined && value !== null && String(value).length <= 60 ? ` "${value}"` : '';
      return ApiError.conflict(
        `${humanizeField(first || 'value')}${shown} is already in use. Please use a different one.`
      );
    }

    case 'SequelizeForeignKeyConstraintError': {
      const msg = String(err.message || '');
      if (msg.includes('fk_exp_wote') || msg.includes('work_order_task_expense')) {
        return ApiError.badRequest(
          'Cannot update this work order because a task expense is linked to accounting records.'
        );
      }
      const sqlMessage = err.parent?.sqlMessage || msg;
      if (err.parent?.code === 'ER_ROW_IS_REFERENCED_2' || err.original?.code === 'ER_ROW_IS_REFERENCED_2' || /Cannot delete or update a parent row/i.test(sqlMessage)) {
        const { child } = tablesFromFkMessage(sqlMessage);
        return ApiError.conflict(
          `This record cannot be deleted because it is still used by ${tableLabel(child) || 'other records'}. Remove or reassign those first.`
        );
      }
      const { parent } = tablesFromFkMessage(sqlMessage);
      return ApiError.badRequest(
        `The selected ${singular(parent) || 'related record'} does not exist or was removed. Please refresh the page and select it again.`
      );
    }

    case 'SequelizeDatabaseError': {
      const mapped = mapDatabaseError(err);
      if (mapped) return mapped;
      return null;
    }

    case 'SequelizeConnectionError':
    case 'SequelizeConnectionRefusedError':
    case 'SequelizeConnectionTimedOutError':
    case 'SequelizeHostNotFoundError':
    case 'SequelizeHostNotReachableError':
    case 'SequelizeAccessDeniedError':
    case 'SequelizeConnectionAcquireTimeoutError':
    case 'SequelizeTimeoutError':
      return new ApiError(
        'The database is temporarily unavailable. Please try again in a minute.',
        StatusCodes.SERVICE_UNAVAILABLE
      );

    case 'SequelizeEmptyResultError':
      return ApiError.notFound('The record you are looking for was not found. It may have been deleted.');

    case 'SequelizeOptimisticLockError':
      return ApiError.conflict(
        'This record was changed by someone else while you were editing. Please reload and try again.'
      );

    case 'JsonWebTokenError':
    case 'NotBeforeError':
      return ApiError.unauthorized('Your login is not valid. Please log in again.');

    case 'TokenExpiredError':
      return ApiError.unauthorized('Your session has expired. Please log in again.');

    case 'MulterError': {
      switch (err.code) {
        case 'LIMIT_FILE_SIZE':
          return ApiError.badRequest(`The file is too large. The maximum allowed size is ${MAX_UPLOAD_MB} MB.`);
        case 'LIMIT_FILE_COUNT':
          return ApiError.badRequest('You selected too many files. Please upload fewer files at once.');
        case 'LIMIT_UNEXPECTED_FILE':
          return ApiError.badRequest(
            `The file was sent in an unexpected field${err.field ? ` ("${err.field}")` : ''}, or you attached more files than allowed.`
          );
        case 'LIMIT_FIELD_VALUE':
        case 'LIMIT_FIELD_KEY':
        case 'LIMIT_FIELD_COUNT':
        case 'LIMIT_PART_COUNT':
          return ApiError.badRequest('The upload contains too much data. Please reduce it and try again.');
        default:
          return ApiError.badRequest('The file could not be uploaded. Please check the file and try again.');
      }
    }

    default:
      break;
  }

  // body-parser / http-errors style errors (malformed JSON, payload too large, aborted request…)
  if (err.type === 'entity.parse.failed' || (err instanceof SyntaxError && err.status === 400 && 'body' in err)) {
    return ApiError.badRequest(
      'The data sent to the server was not valid JSON. Please refresh the page and try again.'
    );
  }
  if (err.type === 'entity.too.large' || err.status === 413 || err.statusCode === 413) {
    return new ApiError(
      `The request is too large (maximum ${MAX_BODY_MB} MB). Please reduce the size of the data or attachments.`,
      StatusCodes.REQUEST_TOO_LONG
    );
  }
  if (err.type === 'request.aborted' || err.code === 'ECONNABORTED') {
    return ApiError.badRequest('The request was interrupted before it finished. Please try again.');
  }
  if (err.type === 'encoding.unsupported' || err.type === 'charset.unsupported') {
    return ApiError.badRequest('The request used an unsupported text encoding.');
  }

  // File-system problems (uploads, PDFs, exports)
  if (err.code === 'ENOENT') {
    return ApiError.notFound('The requested file could not be found. It may have been removed.');
  }
  if (err.code === 'ENOSPC') {
    return new ApiError(
      'The server has run out of storage space and could not save your file. Please contact support.',
      StatusCodes.INSUFFICIENT_STORAGE
    );
  }
  if (err.code === 'EACCES' || err.code === 'EPERM') {
    return new ApiError(
      'The server is not allowed to save or read this file. Please contact support.',
      StatusCodes.INTERNAL_SERVER_ERROR
    );
  }

  // External services (email, APIs, headless browser)
  if (['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ESOCKET', 'EENVELOPE', 'EAUTH'].includes(err.code)) {
    return new ApiError(
      'A connected service (email or an external system) could not be reached. Please try again shortly.',
      StatusCodes.BAD_GATEWAY
    );
  }
  if (err.name === 'TimeoutError' && /puppeteer|waiting for|navigation/i.test(String(err.message))) {
    return new ApiError(
      'The PDF took too long to generate. Please try again.',
      StatusCodes.GATEWAY_TIMEOUT
    );
  }
  if (/puppeteer|chrom(e|ium)|launch the browser|browser has disconnected|Target closed|Protocol error/i.test(String(err.message || ''))) {
    return new ApiError(
      'The PDF could not be generated right now. Please try again in a moment.',
      StatusCodes.SERVICE_UNAVAILABLE
    );
  }

  // Intentional client errors thrown as plain Error with a 4xx status (e.g. Object.assign(new Error(), {statusCode: 404}))
  const status = err.statusCode || err.status;
  if (status && err.message && ((status >= 400 && status < 500) || (err.expose === true && status < 600))) {
    return new ApiError(err.message, status, err.errors || null);
  }

  return null;
};

/**
 * Error Handler Middleware
 */
const errorHandler = (err, req, res, next) => {
  const supportRef = buildSupportRef();

  // Log error (full technical detail stays on the server)
  logger.error('Error:', {
    ref: supportRef,
    message: err.message,
    stack: err.stack,
    url: req.url,
    method: req.method,
    ip: req.ip,
    userId: req.user?.id,
    tenantId: req.tenant?.id,
  });

  let error = normalizeError(err);

  // Unknown error → 500 with a clear, honest message and a reference to quote to support
  if (!error) {
    error = new ApiError(
      `Something went wrong on our side and your request could not be completed. Please try again; if it keeps happening, contact support and quote reference ${supportRef}.`,
      StatusCodes.INTERNAL_SERVER_ERROR
    );
    error.isUnknown = true;
  } else if (error.statusCode >= StatusCodes.INTERNAL_SERVER_ERROR && !error.isUnknown) {
    error.message = `${error.message} (ref ${supportRef})`;
  }

  // Record genuine server errors (5xx) only — operational 4xx client errors
  // (bad input, unauthorized, not found, etc.) are normal application flow,
  // not bugs, and are never written to error_logs.
  if (error.statusCode >= StatusCodes.INTERNAL_SERVER_ERROR) {
    persistErrorLog({
      statusCode: error.statusCode,
      errorName: err.name,
      message: `[${supportRef}] ${err.message}`,
      stack: err.stack,
      method: req.method,
      url: req.originalUrl || req.url,
      ipAddress: req.ip,
      tenantId: req.tenant?.id ?? null,
      userId: req.user?.id ?? null,
    });
  }

  // Never send stack traces / SQL to the client.
  const friendlyMessage = error.isUnknown
    ? error.message
    : buildUserFriendlyMessage(error.message, error.errors);
  return ApiResponse.error(res, friendlyMessage, error.statusCode, error.errors);
};

/**
 * Handle 404 Not Found
 */
const notFoundHandler = (req, res, next) => {
  const error = ApiError.notFound(
    `The page or action you requested (${req.method} ${req.originalUrl.split('?')[0]}) does not exist. The app may need a refresh after an update.`
  );
  next(error);
};

/**
 * Async Error Handler Wrapper
 */
const asyncHandler = fn => {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
};

module.exports = {
  errorHandler,
  notFoundHandler,
  asyncHandler,
  normalizeError,
};
