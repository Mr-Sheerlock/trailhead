/** Express router providing permit related routes
 * @module Routers/permitTypeRouter
 * @requires express
 */
const express = require('express');
const {
  auth: { protect },
} = require('@trailhead/common');
const permitTypeController = require('../controllers/permitTypeController');

/**
 * Express router to mount permit related functions on.
 * @type {object}
 * @const
 * @namespace permitTypeRouter
 */
const router = express.Router();

router.use(protect);

router.post('/', permitTypeController.createPermitType);
router.patch('/:id', permitTypeController.editPermitType);

module.exports = router;
