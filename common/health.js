const express = require('express');
const mongoose = require('mongoose');

/**
 * GET /health: 200 when this service can reach both MongoDB and RabbitMQ, 503 otherwise.
 * Used by docker-compose healthchecks and the e2e tests.
 * @param {string} serviceName
 * @param {import('./messaging/broker')} [broker]
 */
module.exports = (serviceName, broker) => {
  const router = express.Router();
  router.get('/health', (req, res) => {
    const mongo = mongoose.connection.readyState === 1;
    const rabbitmq = broker ? broker.connected : true;
    res.status(mongo && rabbitmq ? 200 : 503).json({
      service: serviceName,
      mongo,
      rabbitmq,
    });
  });
  return router;
};
