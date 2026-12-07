const crypto = require('crypto');
const mongoose = require('mongoose');

/**
 * Transactional outbox.
 *
 * Problem it solves: "save to the database, then publish to RabbitMQ" can fail halfway. If the process
 * crashes (or RabbitMQ is down) after the save, the event is lost; publishing first is worse, since the
 * save might then roll back.
 *
 * Instead, a message is written to the `outbox` collection in the SAME transaction as the data change, so
 * both commit or neither does. A relay then publishes outbox rows and marks them sent. A crash between
 * publishing and marking means the row is published again: delivery is at-least-once, which is why
 * consumers must be idempotent (see idempotent.js).
 */
const outboxSchema = new mongoose.Schema(
  {
    _id: String, // = message.messageId
    message: { type: Object, required: true },
    createdAt: { type: Date, default: Date.now },
    sentAt: { type: Date, default: null },
  },
  { collection: 'outbox', versionKey: false }
);
outboxSchema.index({ sentAt: 1, createdAt: 1 });
const Outbox = mongoose.model('Outbox', outboxSchema);

/**
 * Builds a message envelope.
 * @param {string} type - One of MessageTypes (also the routing key).
 * @param {object} payload
 * @param {string} [correlationId] - Ties messages of one saga together.
 */
const createMessage = (type, payload, correlationId) => ({
  messageId: crypto.randomUUID(),
  type,
  occurredAt: new Date().toISOString(),
  correlationId,
  payload,
});

/**
 * Adds a message to the outbox inside the caller's transaction.
 * @param {import('mongoose').ClientSession} session
 * @param {string} type
 * @param {object} payload
 * @param {{ correlationId?: string }} [options]
 * @returns {Promise<object>} The message.
 */
const addToOutbox = async (session, type, payload, { correlationId } = {}) => {
  const message = createMessage(type, payload, correlationId);
  await Outbox.create([{ _id: message.messageId, message }], { session });
  return message;
};

/**
 * Publishes unsent outbox rows, oldest first, every `intervalMs`.
 * Set RELAY_PAUSED=true to stop publishing (for demonstrating that nothing is lost meanwhile).
 * @param {import('./broker')} broker
 */
const startOutboxRelay = (broker, { intervalMs = 200 } = {}) => {
  let busy = false;

  const publishPending = async () => {
    if (busy || process.env.RELAY_PAUSED === 'true' || !broker.connected)
      return;
    busy = true;
    try {
      const pending = await Outbox.find({ sentAt: null })
        .sort({ createdAt: 1 })
        .limit(100);
      // Sequential on purpose: preserves the order the messages were written in
      // eslint-disable-next-line no-restricted-syntax
      for (const row of pending) {
        // eslint-disable-next-line no-await-in-loop
        await broker.publish(row.message);
        // eslint-disable-next-line no-await-in-loop
        await Outbox.updateOne({ _id: row._id }, { sentAt: new Date() });
      }
    } catch (err) {
      console.error(`[outbox] publishing failed, will retry: ${err.message}`);
    } finally {
      busy = false;
    }
  };

  if (process.env.RELAY_PAUSED === 'true') {
    console.warn(
      '[outbox] RELAY_PAUSED=true: messages are stored but not published'
    );
  }
  return setInterval(publishPending, intervalMs);
};

module.exports = { Outbox, addToOutbox, startOutboxRelay, createMessage };
