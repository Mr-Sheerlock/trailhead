const express = require('express');
const { AppError, errorHandler, health } = require('@trailhead/common');
const authenticationRouter = require('./routes/authenticationRoute');
const passportRouter = require('./routes/passportRoute');

/**
 * Identity service: users, signup/login, email confirmation, password resets and OAuth.
 * It is the only service that writes users, and the only one that issues JWTs.
 * @param {import('@trailhead/common').Broker} broker
 */
module.exports = (broker) => {
  const app = express();
  app.enable('trust proxy');
  app.use(express.json());

  app.use(health('identity', broker));
  app.use('/api/v1/oauth', passportRouter);
  app.use('/api/v1', authenticationRouter);

  app.all('*', (req, res, next) => {
    next(new AppError(`Can't find ${req.originalUrl} on this server!`, 404));
  });
  app.use(errorHandler);
  return app;
};
