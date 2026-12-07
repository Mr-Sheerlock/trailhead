const {
  db: { withTransaction },
  addToOutbox,
  MessageTypes,
} = require('@trailhead/common');
const User = require('./models/userModel');
const EmailConfirm = require('./models/emailConfirmModel');

/**
 * Every write to a user goes through here, so the change and the event announcing it commit together
 * (transactional outbox). Catalog and Ordering keep their copies of the users up to date from these events.
 */

/** The part of a user other services need. Never includes the password. */
const toPayload = (user) => ({
  id: String(user._id),
  name: {
    firstName: user.name && user.name.firstName,
    lastName: user.name && user.name.lastName,
  },
  email: user.email,
  passwordChangedAt: user.passwordChangedAt,
  accountConfirmation: user.accountConfirmation,
  // Lets consumers ignore an older update that arrives after a newer one
  version: Date.now(),
});

/**
 * Creates a user and publishes identity.user.registered.
 * @param {object} data
 * @returns {Promise<object>} The new user document.
 */
exports.createUser = (data) =>
  withTransaction(async (session) => {
    const [user] = await User.create([data], { session });
    await addToOutbox(session, MessageTypes.USER_REGISTERED, toPayload(user));
    return user;
  });

/**
 * Saves changes made to a user document (password, confirmation, email...) and publishes
 * identity.user.updated.
 * @param {object} user - A user document with pending changes.
 * @returns {Promise<object>}
 */
exports.saveUser = (user) =>
  withTransaction(async (session) => {
    await user.save({ session });
    await addToOutbox(session, MessageTypes.USER_UPDATED, toPayload(user));
    return user;
  });

/**
 * Marks a user's email as confirmed and publishes identity.user.updated.
 * @param {string} userId
 */
exports.confirmUser = (userId) =>
  withTransaction(async (session) => {
    const user = await User.findByIdAndUpdate(
      userId,
      { accountConfirmation: true },
      { new: true, session }
    );
    if (user) {
      await addToOutbox(session, MessageTypes.USER_UPDATED, toPayload(user));
    }
    return user;
  });

/**
 * Deletes a user (and any pending email confirmation) and publishes identity.user.deleted.
 * @param {string} userId
 */
exports.deleteUser = (userId) =>
  withTransaction(async (session) => {
    await EmailConfirm.deleteMany({ userID: userId }, { session });
    await User.deleteOne({ _id: userId }, { session });
    await addToOutbox(session, MessageTypes.USER_DELETED, {
      id: String(userId),
      version: Date.now(),
    });
  });
