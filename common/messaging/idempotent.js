const mongoose = require('mongoose');
const { withTransaction } = require('../db');

/**
 * Idempotent consumer.
 *
 * RabbitMQ (and our outbox relay) deliver at-least-once, so the same message can arrive twice.
 * Each handler records the messages it has processed in `processed_messages`, in the same transaction as
 * its own changes. A message already recorded is skipped, so its effects are applied exactly once.
 */
const processedSchema = new mongoose.Schema(
  {
    _id: String, // `${consumer}:${messageId}`
    type: String,
    processedAt: { type: Date, default: Date.now },
  },
  { collection: 'processed_messages', versionKey: false }
);
const ProcessedMessage = mongoose.model('ProcessedMessage', processedSchema);

const isDuplicateOf = (err, key) =>
  err && err.code === 11000 && JSON.stringify(err.keyValue || {}).includes(key);

/**
 * Runs `fn(session)` once per message for the named consumer, inside a transaction.
 * @param {string} consumer - Name of the handler (one message can feed several handlers).
 * @param {object} message
 * @param {(session) => Promise<void>} fn - Database changes only (it may be retried).
 * @returns {Promise<boolean>} false if the message had already been processed.
 */
const handleOnce = async (consumer, message, fn) => {
  const key = `${consumer}:${message.messageId}`;
  try {
    return await withTransaction(async (session) => {
      if (await ProcessedMessage.exists({ _id: key }).session(session)) {
        return false;
      }
      await ProcessedMessage.create([{ _id: key, type: message.type }], {
        session,
      });
      await fn(session);
      return true;
    });
  } catch (err) {
    // Two deliveries of the same message raced each other: the other one won
    if (isDuplicateOf(err, key)) return false;
    throw err;
  }
};

/**
 * For handlers whose effect is outside the database (e.g. sending an email), which can't be rolled back:
 * runs `fn()` and only then records the message. A crash in between means the effect may happen twice,
 * so this is "at least once", not "exactly once".
 * @param {string} consumer
 * @param {object} message
 * @param {() => Promise<void>} fn
 * @returns {Promise<boolean>} false if the message had already been processed.
 */
const handleSideEffectOnce = async (consumer, message, fn) => {
  const key = `${consumer}:${message.messageId}`;
  if (await ProcessedMessage.exists({ _id: key })) return false;
  await fn();
  try {
    await ProcessedMessage.create({ _id: key, type: message.type });
  } catch (err) {
    if (!isDuplicateOf(err, key)) throw err;
  }
  return true;
};

module.exports = { ProcessedMessage, handleOnce, handleSideEffectOnce };
