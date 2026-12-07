const jwt = require('jsonwebtoken');
const { promisify } = require('util');
const AppError = require('./utils/appError');
const catchAsync = require('./utils/catchAsync');
const { getUserReplicaModel } = require('./replicas');

/**
 * Reads the JWT from, in order of priority, a `token` header, a `token` body field or the
 * `Authorization: Bearer` header.
 */
const getRequestToken = (req) => {
  if (req.headers.token) return req.headers.token;
  if (req.body && req.body.token) return req.body.token;
  const { authorization } = req.headers;
  if (authorization && authorization.startsWith('Bearer')) {
    return authorization.split(' ')[1];
  }
};

/**
 * Express middleware for Catalog and Ordering: verifies the JWT locally (no call to Identity) and looks the
 * user up in this service's own copy of the users, which Identity keeps current through events.
 * Rejects missing or invalid tokens, unknown users and tokens issued before a password change (401).
 */
const protect = catchAsync(async (req, res, next) => {
  const token = getRequestToken(req);
  if (!token) {
    return next(
      new AppError('You are not logged in! Please log in to get access.', 401)
    );
  }

  let decoded;
  try {
    decoded = await promisify(jwt.verify)(token, process.env.JWT_SECRET);
  } catch (err) {
    return next(new AppError('Could not decode token.', 401));
  }

  const user = await getUserReplicaModel().findById(decoded.id);
  if (!user) {
    return next(
      new AppError(
        'The user belonging to this token does no longer exist.',
        401
      )
    );
  }
  if (
    user.passwordChangedAt &&
    decoded.iat < Math.floor(user.passwordChangedAt.getTime() / 1000)
  ) {
    return next(
      new AppError('User recently changed password! Please log in again.', 401)
    );
  }

  req.user = user;
  next();
});

module.exports = { protect, getRequestToken };
