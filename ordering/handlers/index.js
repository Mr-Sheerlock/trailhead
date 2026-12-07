const {
  handleOnce,
  MessageTypes,
  replicas: { applyUserEvent },
} = require('@trailhead/common');
const catalogHandlers = require('./catalogHandlers');
const emailHandlers = require('./emailHandler');
const sagaHandlers = require('../saga/replyHandler');

/**
 * Handlers that only change Ordering's database: each runs once per message, in a transaction.
 * Message type -> handler(message, session).
 */
const transactionalHandlers = {
  [MessageTypes.USER_REGISTERED]: applyUserEvent,
  [MessageTypes.USER_UPDATED]: applyUserEvent,
  [MessageTypes.USER_DELETED]: applyUserEvent,
  ...catalogHandlers,
  ...sagaHandlers,
};

/** Handlers with external side effects (email). They manage their own idempotency. */
const sideEffectHandlers = emailHandlers;

/** @param {import('@trailhead/common').Broker} broker */
exports.subscribe = (broker) =>
  broker.subscribe('ordering', async (message) => {
    if (sideEffectHandlers[message.type]) {
      await sideEffectHandlers[message.type](message);
      return;
    }
    const handler = transactionalHandlers[message.type];
    if (!handler) {
      // Bound in topology.js but not handled: fail loudly so it ends up in the dead-letter queue
      throw new Error(`ordering has no handler for ${message.type}`);
    }
    await handleOnce('ordering', message, (session) =>
      handler(message, session)
    );
  });
