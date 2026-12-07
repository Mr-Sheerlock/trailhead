/** Express router providing the ranger's trail management routes
 * @module Routers/rangerRouter
 * @requires express
 */
const express = require('express');
const {
  auth: { protect },
} = require('@trailhead/common');
const rangerController = require('../controllers/rangerController');

const router = express.Router();

router.use(protect);

/**
 * Route serving the ranger to get Trails
 * @name get/
 * @function
 * @memberof module:Routers/rangerRouter
 * @inner
 * @param {string} path - Express path
 * @param {callback} middleware - Express middleware.
 */
router.get('/', rangerController.getTrails);

/**
 * Route serving the ranger to get a Trail by ID (GET) or delete it (DELETE)
 * @name get|delete/:id
 * @function
 * @memberof module:Routers/rangerRouter
 * @inner
 * @param {string} path - Express path
 * @param {callback} middleware - Express middleware.
 */
router
  .route('/:id')
  .get(rangerController.getTrail)
  .delete(rangerController.deleteTrail);

/**
 * Route serving the ranger to get a trail's permit types
 * @name get/:id/permit-types
 * @function
 * @memberof module:Routers/rangerRouter
 * @inner
 * @param {string} path - Express path
 * @param {callback} middleware - Express middleware.
 */
router.get('/:id/permit-types', rangerController.getTrailPermitTypesByRanger);

module.exports = router;
