const crypto = require('crypto');
const {
  AppError,
  addToOutbox,
  MessageTypes,
  db: { withTransaction },
} = require('@trailhead/common');
const Permit = require('../models/permitModel');
const Saga = require('../models/sagaModel');
const { reserveSeats, releaseSeats } = require('../inventory');

/**
 * Permit with a pass code: an ORCHESTRATED saga. Ordering (the orchestrator) drives it; Catalog owns
 * pass codes and their usage counts, so it must reserve one use of the code.
 *
 *   1. Ordering, one transaction: reserve the seats, save the permits as PENDING, save the saga,
 *      and add the command catalog.passcode.reserve to the outbox.
 *   2. Catalog reserves a use (or refuses) and replies on ordering.saga.reply (see replyHandler.js).
 *   3. Ordering confirms the permits with the discount, or compensates: releases the seats.
 *   4. No reply in time (e.g. Catalog is down): Ordering compensates and sends catalog.passcode.release.
 *
 * The HTTP request waits for the saga to finish, so clients get a synchronous answer.
 */
const SAGA_TIMEOUT_MS = Number(process.env.SAGA_TIMEOUT_MS) || 5000;
// The request handler compensates at SAGA_TIMEOUT_MS; the watchdog only catches sagas whose request
// handler died (e.g. Ordering restarted mid-saga), so it waits a little longer.
const WATCHDOG_GRACE_MS = 3000;
const POLL_INTERVAL_MS = 50;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const totalOf = (permits) =>
  permits.reduce((sum, permit) => sum + permit.price * permit.quantity, 0);

/**
 * Compensation: if the saga is still PENDING, marks it COMPENSATED, rejects its permits, releases its
 * seats and tells Catalog to release the pass code use (in case it was reserved). Safe to call more than
 * once and from several places: only the first call that finds it PENDING does anything.
 * @returns {Promise<boolean>} Whether this call compensated the saga.
 */
const compensateSaga = (sagaId, reason) =>
  withTransaction(async (session) => {
    const saga = await Saga.findOneAndUpdate(
      { _id: sagaId, status: 'PENDING' },
      { status: 'COMPENSATED', reason },
      { new: true, session }
    );
    if (!saga) return false;

    await Permit.updateMany(
      { sagaId, status: 'PENDING' },
      { status: 'REJECTED' },
      { session }
    );
    await releaseSeats(session, saga.items);
    await addToOutbox(
      session,
      MessageTypes.RELEASE_PASS_CODE,
      { sagaId },
      { correlationId: sagaId }
    );
    return true;
  });

/** Waits until the saga leaves PENDING, or the timeout passes. Returns the saga. */
const waitForOutcome = async (sagaId, timeoutMs) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const saga = await Saga.findById(sagaId);
    if (saga.status !== 'PENDING' || Date.now() >= deadline) return saga;
    // eslint-disable-next-line no-await-in-loop
    await sleep(POLL_INTERVAL_MS);
  }
};

/** Maps a finished saga to its HTTP result. */
const toResult = async (saga) => {
  if (saga.status === 'COMPLETED') {
    const permits = await Permit.find({ sagaId: saga._id });
    return { totalPrice: saga.totalPrice, permits };
  }
  if (saga.status === 'REJECTED' && saga.reason === 'not_found') {
    throw new AppError('Invalid pass code provided!', 404);
  }
  if (saga.status === 'REJECTED' && saga.reason === 'limit_reached') {
    throw new AppError('This pass code has reached its usage limit', 400);
  }
  if (saga.status === 'REJECTED') {
    throw new AppError('The permit could not be completed.', 400);
  }
  throw new AppError(
    'The permit could not be completed right now. Please try again.',
    503
  );
};

/**
 * Runs the saga for validated, unsaved permits and returns { totalPrice, permits } once confirmed.
 * @param {object} req - The permit request (passCode and trailID in the body).
 * @param {object[]} permits - Validated Permit documents (from the permit controller).
 * @throws {AppError} 404 unknown code, 400 usage limit or sold out, 503 if Catalog didn't answer in time.
 */
exports.bookWithPassCode = async (req, permits) => {
  const sagaId = crypto.randomUUID();
  const { passCode, trailID } = req.body;

  await withTransaction(async (session) => {
    await reserveSeats(session, permits);
    await Permit.insertMany(
      permits.map((permit) => ({
        ...permit.toObject(),
        status: 'PENDING',
        sagaId,
      })),
      { session }
    );
    await Saga.create(
      [
        {
          _id: sagaId,
          trailID,
          passCode,
          items: permits.map(({ permitTypeID, quantity }) => ({
            permitTypeID,
            quantity,
          })),
          totalPrice: totalOf(permits),
          expiresAt: new Date(Date.now() + SAGA_TIMEOUT_MS + WATCHDOG_GRACE_MS),
        },
      ],
      { session }
    );
    await addToOutbox(
      session,
      MessageTypes.RESERVE_PASS_CODE,
      { sagaId, codeName: passCode, trailID: String(trailID) },
      { correlationId: sagaId }
    );
  });

  let saga = await waitForOutcome(sagaId, SAGA_TIMEOUT_MS);
  if (saga.status === 'PENDING') {
    await compensateSaga(sagaId, 'timeout');
    // The reply may have won the race against compensation: report whatever actually happened
    saga = await Saga.findById(sagaId);
  }
  return toResult(saga);
};

/**
 * Crash recovery: every second, compensates sagas left PENDING past their deadline, e.g. because
 * Ordering restarted while a request was waiting.
 */
exports.startSagaWatchdog = () =>
  setInterval(async () => {
    try {
      const expired = await Saga.find({
        status: 'PENDING',
        expiresAt: { $lt: new Date() },
      }).select('_id');
      // eslint-disable-next-line no-restricted-syntax
      for (const { _id } of expired) {
        // eslint-disable-next-line no-await-in-loop
        if (await compensateSaga(_id, 'timeout')) {
          console.warn(`[saga] ${_id} expired: compensated by the watchdog`);
        }
      }
    } catch (err) {
      console.error(`[saga] watchdog failed: ${err.message}`);
    }
  }, 1000);

exports.compensateSaga = compensateSaga;
exports.SAGA_TIMEOUT_MS = SAGA_TIMEOUT_MS;
