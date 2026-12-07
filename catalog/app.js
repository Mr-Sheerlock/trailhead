const express = require('express');
const { AppError, errorHandler, health } = require('@trailhead/common');
const trailRouter = require('./routes/trailRoute');
const rangerRouter = require('./routes/rangerRoute');
const permitTypeRouter = require('./routes/permitTypeRoute');
const passCodeRouter = require('./routes/passCodeRoute');

/**
 * Catalog service: what's for sale. Events (incl. geo search), permit types, pass codes and the
 * rangers' trail management.
 * @param {import('@trailhead/common').Broker} broker
 */
module.exports = (broker) => {
  const app = express();
  app.enable('trust proxy');
  app.use(express.json());

  app.use(health('catalog', broker));
  app.use('/api/v1/trails', trailRouter);
  app.use('/api/v1/permit-types', permitTypeRouter);
  app.use('/api/v1/rangers/trails', rangerRouter);
  app.use('/api/v1/passcodes', passCodeRouter);

  app.all('*', (req, res, next) => {
    next(new AppError(`Can't find ${req.originalUrl} on this server!`, 404));
  });
  app.use(errorHandler);
  return app;
};
