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
 * both commit or neither does. A relay, fed by a change stream on that collection, then publishes outbox
 * rows and marks them sent. A crash between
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

const RETRY_DELAY_MS = 1000;
const CATCH_UP_BATCH_SIZE = 100;

const publishRow = async (broker, row) => {
  await broker.publish(row.message);
  await Outbox.updateOne({ _id: row._id }, { sentAt: new Date() });
};

/**
 * Publishes outbox rows as they are committed, using a MongoDB change stream on the `outbox` collection
 * (no polling). Each insert event carries the full row, so it is published right away and marked sent.
 *
 * The change stream only reports what happens while it is open, so a catch-up pass publishes every row
 * still unsent (oldest first) whenever the relay could have missed something:
 *   - when the stream (re)opens: rows written before startup or while the stream was down;
 *   - when RabbitMQ reconnects, or a publish fails: rows whose insert events were skipped meanwhile.
 * Until a catch-up has finished, insert events are ignored (the catch-up will find those rows), so the
 * order messages were written in is kept. Everything runs one task at a time, for the same reason.
 *
 * Rows published by a catch-up can also arrive later as insert events; those are skipped. Should one slip
 * through, it is a duplicate, which consumers already handle (delivery is at-least-once).
 *
 * Assumes one relay per database (one instance per service): two instances would both publish every row.
 *
 * Set RELAY_PAUSED=true to stop publishing (for demonstrating that nothing is lost meanwhile).
 * @param {import('./broker')} broker
 * @returns {{ stop: () => Promise<void> }}
 */
const startOutboxRelay = (broker) => {
  if (process.env.RELAY_PAUSED === 'true') {
    console.warn(
      '[outbox] RELAY_PAUSED=true: messages are stored but not published'
    );
    return { stop: async () => {} };
  }

  let stream = null;
  let streamLive = false; // the server has opened the stream: from here on, every insert is reported
  let caughtUp = false; // a catch-up has finished since the last time something could have been missed
  let stopped = false;
  let retryTimer = null;
  const publishedByCatchUp = new Set();

  // Tasks run one at a time, in the order they were queued
  let tasks = Promise.resolve();
  const enqueue = (task) => {
    tasks = tasks.then(task).catch((err) => {
      console.error(`[outbox] publishing failed, will retry: ${err.message}`);
      caughtUp = false;
      // eslint-disable-next-line no-use-before-define
      scheduleCatchUp();
    });
  };

  const catchUp = async () => {
    // Without a live stream, rows written after this pass could go unnoticed: wait until it is open.
    // Without RabbitMQ, nothing can be published: the 'connected' event starts a catch-up.
    if (stopped || !streamLive || !broker.connected) return;
    publishedByCatchUp.clear();
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const rows = await Outbox.find({ sentAt: null })
        .sort({ createdAt: 1 })
        .limit(CATCH_UP_BATCH_SIZE)
        .lean();
      // Sequential on purpose: preserves the order the messages were written in
      // eslint-disable-next-line no-restricted-syntax
      for (const row of rows) {
        // eslint-disable-next-line no-await-in-loop
        await publishRow(broker, row);
        publishedByCatchUp.add(row._id);
      }
      if (rows.length < CATCH_UP_BATCH_SIZE) break;
    }
    caughtUp = true;
  };

  const scheduleCatchUp = () => {
    if (stopped || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      enqueue(catchUp);
    }, RETRY_DELAY_MS);
  };

  const onInsert = async (row) => {
    if (stopped || !caughtUp) return; // the next catch-up publishes it
    if (publishedByCatchUp.delete(row._id)) return; // already published
    await publishRow(broker, row);
  };

  const openStream = () => {
    if (stopped) return;
    stream = Outbox.collection.watch([{ $match: { operationType: 'insert' } }]);
    stream.on('change', (change) =>
      enqueue(() => onInsert(change.fullDocument))
    );
    // Emitted once the server has opened the stream (and again as it advances)
    stream.once('resumeTokenChanged', () => {
      streamLive = true;
      enqueue(catchUp);
    });
    // The driver resumes by itself after transient errors; any other error closes the stream
    stream.on('error', (err) =>
      console.error(`[outbox] change stream error: ${err.message}`)
    );
    stream.on('close', () => {
      streamLive = false;
      caughtUp = false;
      stream = null;
      if (!stopped) setTimeout(openStream, RETRY_DELAY_MS);
    });
  };

  const onBrokerConnected = () => enqueue(catchUp);
  broker.on('connected', onBrokerConnected);
  openStream();

  return {
    stop: async () => {
      stopped = true;
      clearTimeout(retryTimer);
      broker.off('connected', onBrokerConnected);
      if (stream) await stream.close().catch(() => {});
      await tasks;
    },
  };
};

module.exports = { Outbox, addToOutbox, startOutboxRelay, createMessage };
