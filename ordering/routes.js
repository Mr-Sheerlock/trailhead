const express = require('express');
const {
  auth: { protect },
} = require('@trailhead/common');
const permitController = require('./controllers/permitController');
const revenueController = require('./controllers/revenueController');
const notificationController = require('./controllers/notificationController');

/**
 * Ordering's part of the public API (the gateway routes these paths here):
 *   POST /api/v1/permits, POST /api/v1/permits/add-hiker
 *   GET  /api/v1/trails/:id/permits, /trails/:id/permits/csv, /trails/:id/revenue
 *   GET  /api/v1/notifications
 */
const permitRouter = express.Router();
permitRouter.use(protect);
permitRouter.post('/add-hiker/', permitController.addHiker);
permitRouter.post('/', permitController.createPermits);

const trailRouter = express.Router();
trailRouter.use(protect);
trailRouter.get('/:id/permits/csv', permitController.getPermitsCSV);
trailRouter.get('/:id/permits', permitController.getTrailPermits);
trailRouter.get('/:id/revenue', revenueController.getTrailRevenue);

const notificationRouter = express.Router();
notificationRouter.get('/', protect, notificationController.getNotification);

/** Internal API for other services. Not routed by the gateway: Docker network only. */
const internalRouter = express.Router();
internalRouter.get('/revenue-summary', revenueController.getRevenueSummary);

module.exports = {
  permitRouter,
  trailRouter,
  notificationRouter,
  internalRouter,
};
