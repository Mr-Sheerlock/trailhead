const {
  handleOnce,
  MessageTypes,
  replicas: { applyUserEvent },
} = require('@trailhead/common');
const PermitType = require('../models/permitTypeModel');
const passCodeHandlers = require('./passCodeHandlers');

/**
 * Keeps Catalog's copy of the seat counts current. Ordering owns the inventory and publishes a snapshot
 * (with an increasing version) after every change; an older snapshot never overwrites a newer one.
 */
const applyInventoryChange = (message, session) => {
  const { permitTypeId, currentReservations, version } = message.payload;
  return PermitType.updateOne(
    { _id: permitTypeId, inventoryVersion: { $lt: version } },
    { $set: { currentReservations, inventoryVersion: version } },
    { session }
  );
};

/** Message type -> handler(message, session). Each runs once per message, in a transaction. */
const handlers = {
  [MessageTypes.USER_REGISTERED]: applyUserEvent,
  [MessageTypes.USER_UPDATED]: applyUserEvent,
  [MessageTypes.USER_DELETED]: applyUserEvent,
  [MessageTypes.INVENTORY_CHANGED]: applyInventoryChange,
  ...passCodeHandlers,
};

/** @param {import('@trailhead/common').Broker} broker */
exports.subscribe = (broker) =>
  broker.subscribe('catalog', async (message) => {
    const handler = handlers[message.type];
    if (!handler) {
      // Bound in topology.js but not handled yet: fail loudly so it ends up in the dead-letter queue
      throw new Error(`catalog has no handler for ${message.type}`);
    }
    await handleOnce('catalog', message, (session) =>
      handler(message, session)
    );
  });
