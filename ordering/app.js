const express = require('express');
const { AppError, errorHandler, health } = require('@trailhead/common');
const {
  permitRouter,
  trailRouter,
  notificationRouter,
  internalRouter,
} = require('./routes');

/**
 * Ordering service: seat inventory, permits (incl. the pass-code saga), notifications and revenue.
 * @param {import('@trailhead/common').Broker} broker
 */
module.exports = (broker) => {
  const app = express();
  app.enable('trust proxy');
  app.use(express.json());

  app.use(health('ordering', broker));
  app.use('/api/v1/permits', permitRouter);
  app.use('/api/v1/trails', trailRouter);
  app.use('/api/v1/notifications', notificationRouter);
  app.use('/internal', internalRouter);

  app.all('*', (req, res, next) => {
    next(new AppError(`Can't find ${req.originalUrl} on this server!`, 404));
  });
  app.use(errorHandler);
  return app;
};
