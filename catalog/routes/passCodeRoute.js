/** Express router providing pass code related routes
 * @module Routers/passCodeRouter
 * @requires express
 */
const express = require('express');
const {
  auth: { protect },
} = require('@trailhead/common');
const passCodeController = require('../controllers/passCodeController');

const router = express.Router();

router.use(protect);

router.post('/', passCodeController.createPassCode);
router.post(
  '/csv',
  passCodeController.uploadCSV.single('csvFile'), // name of the file field expected from the client
  passCodeController.createPassCodeCSV
);

module.exports = router;
