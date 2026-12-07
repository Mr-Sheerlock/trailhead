const mongoose = require('mongoose');

/**
 * Connects mongoose to this service's own database.
 * Transactions need MongoDB to run as a replica set (docker-compose starts a single-node one).
 * @param {string} uri
 */
exports.connectMongo = async (uri) => {
  await mongoose.connect(uri);
  console.log(`[mongo] connected to ${mongoose.connection.name}`);
};

/**
 * Runs `fn(session)` inside a MongoDB transaction and returns its result.
 * Every write that should commit (or roll back) together must pass `{ session }`.
 * The driver retries `fn` on transient errors (e.g. write conflicts), so `fn` must only do database work,
 * never external side effects such as sending email or HTTP calls.
 * @param {(session: import('mongoose').ClientSession) => Promise<*>} fn
 * @returns {Promise<*>}
 */
exports.withTransaction = async (fn) => {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
};
