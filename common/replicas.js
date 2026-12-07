const mongoose = require('mongoose');
const { MessageTypes } = require('./messaging/topology');

/**
 * Applies a change to a local read-only copy, unless the copy already holds a newer version.
 * Messages can arrive out of order (e.g. after a retry), so each one carries the version of the data it
 * describes, and an older version never overwrites a newer one.
 * @returns {Promise<boolean>} whether the copy changed.
 */
const upsertIfNewer = async (Model, id, version, fields, session) => {
  const { matchedCount } = await Model.updateOne(
    { _id: id, version: { $lt: version } },
    { $set: { ...fields, version } },
    { session }
  );
  if (matchedCount) return true;
  if (await Model.exists({ _id: id }).session(session)) return false; // stored copy is newer
  await Model.create([{ _id: id, ...fields, version }], { session });
  return true;
};

/**
 * The slice of Identity's users that other services need: who someone is (for auth and for names/emails
 * shown to rangers and hikers). Identity is the only service that writes users; others follow its trails.
 */
const userReplicaSchema = new mongoose.Schema(
  {
    _id: mongoose.Schema.ObjectId,
    name: { firstName: String, lastName: String },
    email: { type: String, index: true },
    passwordChangedAt: Date,
    accountConfirmation: Boolean,
    version: { type: Number, default: 0 },
  },
  { collection: 'user_replicas', versionKey: false }
);

/**
 * Returns the users-copy model (registered once per process).
 */
const getUserReplicaModel = () =>
  mongoose.models.UserReplica ||
  mongoose.model('UserReplica', userReplicaSchema);

/**
 * Applies an identity.user.* event to the local users copy.
 * @param {object} message
 * @param {import('mongoose').ClientSession} session
 */
const applyUserEvent = async (message, session) => {
  const UserReplica = getUserReplicaModel();
  const { id, version, ...fields } = message.payload;
  if (message.type === MessageTypes.USER_DELETED) {
    await UserReplica.deleteOne({ _id: id }, { session });
    return;
  }
  await upsertIfNewer(UserReplica, id, version, fields, session);
};

module.exports = { upsertIfNewer, getUserReplicaModel, applyUserEvent };
