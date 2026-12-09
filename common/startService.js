const mongoose = require('mongoose');
const { connectMongo } = require('./db');
const Broker = require('./messaging/broker');
const { startOutboxRelay } = require('./messaging/outbox');

const requireEnv = (name) => {
  if (!process.env[name])
    throw new Error(`Missing environment variable ${name}`);
  return process.env[name];
};

/**
 * Starts a service: connects MongoDB and RabbitMQ, starts the outbox relay, registers the message
 * subscriptions, then starts the HTTP server.
 *
 * @param {object} options
 * @param {string} options.name - Service name (also its queue name).
 * @param {(broker: Broker) => import('express').Express} options.createApp
 * @param {(broker: Broker) => Promise<void>} [options.subscribe] - Registers message handlers.
 * @param {(broker: Broker) => (void | (() => Promise<void>))} [options.onStarted] - Starts background jobs
 *   (e.g. saga watchdog); may return a function that stops them, run on shutdown.
 */
module.exports = async ({ name, createApp, subscribe, onStarted }) => {
  process.on('unhandledRejection', (err) => {
    console.error(`[${name}] unhandled rejection`, err);
  });

  await connectMongo(requireEnv('MONGO_URI'));
  // Build indexes (unique keys are relied on for idempotency) before taking traffic
  await Promise.all(
    Object.values(mongoose.models).map((Model) => Model.init())
  );

  const broker = new Broker(requireEnv('RABBITMQ_URL'), name);
  await broker.connect();
  if (subscribe) await subscribe(broker);
  const relay = startOutboxRelay(broker);

  const port = Number(process.env.PORT) || 3000;
  const server = createApp(broker).listen(port, () => {
    console.log(`[${name}] listening on port ${port}`);
  });
  const stopBackgroundJobs = onStarted ? onStarted(broker) : null;

  const shutdown = async () => {
    console.log(`[${name}] shutting down`);
    server.close();
    if (typeof stopBackgroundJobs === 'function') {
      await stopBackgroundJobs().catch(() => {});
    }
    await relay.stop();
    await broker.close().catch(() => {});
    await mongoose.disconnect();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
};
