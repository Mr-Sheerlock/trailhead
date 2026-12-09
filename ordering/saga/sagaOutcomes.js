const Saga = require('../models/sagaModel');

/**
 * Tells waiting HTTP requests that their saga has finished, without polling the database.
 *
 * The outcome is always written to the saga document, by whichever Ordering instance handled it (the reply
 * handler, a compensation, the watchdog). Each instance opens ONE change stream on `sagas`, reporting
 * transitions out of PENDING, and wakes the request waiting for that saga, if it holds one. Waiting is only
 * for the client's benefit: the saga finishes correctly whether or not anyone is told.
 *
 * Nothing is lost if the stream misses an event:
 *   - a request checks the saga once right after registering, in case the outcome landed before that;
 *   - every time the stream (re)opens, one query rechecks every saga still being waited for;
 *   - and in the worst case the request's timeout fires, and the caller reads the saga again.
 */

const REOPEN_DELAY_MS = 1000;
const FINAL_STATUSES = ['COMPLETED', 'REJECTED', 'COMPENSATED'];

const waiters = new Map(); // sagaId -> wake(); only the requests in flight in this process
let stream = null;
let stopped = false;

const wake = (sagaId) => {
  const wakeWaiter = waiters.get(sagaId);
  if (wakeWaiter) wakeWaiter();
};

/** Wakes every waiter whose saga has already finished: covers events missed while the stream was down. */
const recheckWaiters = async () => {
  if (waiters.size === 0) return;
  const finished = await Saga.find(
    { _id: { $in: [...waiters.keys()] }, status: { $ne: 'PENDING' } },
    { _id: 1 }
  ).lean();
  finished.forEach(({ _id }) => wake(_id));
};

const openStream = () => {
  if (stopped) return;
  // Every transition sets `status` with an update ($set), so the update event names it: no need to look
  // up the full document
  stream = Saga.collection.watch([
    {
      $match: {
        operationType: 'update',
        'updateDescription.updatedFields.status': { $in: FINAL_STATUSES },
      },
    },
  ]);
  stream.on('change', (change) => wake(change.documentKey._id));
  // Emitted once the server has opened the stream: from here on no transition is missed
  stream.once('resumeTokenChanged', () => {
    recheckWaiters().catch((err) =>
      console.error(`[saga] recheck failed: ${err.message}`)
    );
  });
  // The driver resumes by itself after transient errors; any other error closes the stream
  stream.on('error', (err) =>
    console.error(`[saga] outcome stream error: ${err.message}`)
  );
  stream.on('close', () => {
    stream = null;
    if (!stopped) setTimeout(openStream, REOPEN_DELAY_MS);
  });
};

/**
 * Opens the change stream. Call once, at startup.
 * @returns {() => Promise<void>} Closes it.
 */
exports.startSagaOutcomeStream = () => {
  stopped = false;
  openStream();
  return async () => {
    stopped = true;
    if (stream) await stream.close().catch(() => {});
  };
};

/**
 * Waits until the saga leaves PENDING, or the timeout passes. Returns the saga as it is then.
 * Costs two reads: one check right after registering, one once woken.
 * @param {string} sagaId
 * @param {number} timeoutMs
 */
exports.waitForOutcome = async (sagaId, timeoutMs) => {
  let timer;
  const woken = new Promise((resolve) => {
    // Register BEFORE checking, so an outcome landing in between still wakes us
    waiters.set(sagaId, resolve);
    timer = setTimeout(resolve, timeoutMs);
  });
  try {
    const saga = await Saga.findById(sagaId);
    if (saga.status !== 'PENDING') return saga;
    await woken;
    return await Saga.findById(sagaId);
  } finally {
    clearTimeout(timer);
    waiters.delete(sagaId);
  }
};
