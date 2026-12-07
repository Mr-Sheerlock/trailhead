/**
 * @trailhead/common: shared building blocks for the Trailhead services.
 */
const AppError = require('./utils/appError');
const catchAsync = require('./utils/catchAsync');
const hashToken = require('./utils/hashToken');
const filterObj = require('./utils/filterObj');
const getPagination = require('./utils/pagination');
const csv = require('./utils/csv');
const sendEmail = require('./utils/email');
const oauthUser = require('./utils/oauthUser');
const errorHandler = require('./errorHandler');
const db = require('./db');
const auth = require('./auth');
const health = require('./health');
const replicas = require('./replicas');
const startService = require('./startService');
const Broker = require('./messaging/broker');
const topology = require('./messaging/topology');
const outbox = require('./messaging/outbox');
const idempotent = require('./messaging/idempotent');

module.exports = {
  // errors and utilities
  AppError,
  catchAsync,
  errorHandler,
  hashToken,
  filterObj,
  getPagination,
  csv,
  sendEmail,
  oauthUser,
  // infrastructure
  db,
  health,
  startService,
  // messaging
  Broker,
  ...topology,
  ...outbox,
  ...idempotent,
  // cross-service data
  auth,
  replicas,
};
