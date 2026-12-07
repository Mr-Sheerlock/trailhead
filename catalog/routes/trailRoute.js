/** Express router providing trail related routes
 * @module Routers/trailRouter
 * @requires express
 */
const express = require('express');
const {
  auth: { protect },
} = require('@trailhead/common');
const trailController = require('../controllers/trailController');
const permitTypeController = require('../controllers/permitTypeController');
const passCodeController = require('../controllers/passCodeController');

const router = express.Router();

router.get('/', trailController.getTrails);
router
  .route('/:id')
  .get(trailController.getTrail)
  .post(trailController.getTrailWithPassword);

//from here down are requests that are available after you are logged in only
router.use(protect);

router.post('/', trailController.uploadTrailPhoto, trailController.createTrail);
router.patch('/:id', trailController.editTrail);
router.get('/:id/permit-types', permitTypeController.getTrailPermitTypes);
router.get('/:id/passcodes', passCodeController.getTrailPassCodes);

module.exports = router;
