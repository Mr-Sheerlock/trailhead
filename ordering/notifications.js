const {
  replicas: { getUserReplicaModel },
} = require('@trailhead/common');
const Notification = require('./models/notificationModel');

/**
 * Creates an in-app notification for a registered user, looked up by email in Ordering's users copy.
 * Guests without an account are skipped (they only get emails).
 * @param {import('mongoose').ClientSession} session
 * @param {{ hikerEmail: string, rangerID: string, trailName: string, type: string }} details
 * @returns {Promise<boolean>} Whether a notification was created.
 */
exports.notifyUser = async (
  session,
  { hikerEmail, rangerID, trailName, type }
) => {
  const UserReplica = getUserReplicaModel();
  const hiker = await UserReplica.findOne({
    email: String(hikerEmail).toLowerCase(),
  }).session(session);
  if (!hiker) return false;

  const ranger = rangerID
    ? await UserReplica.findById(rangerID).session(session)
    : null;
  await Notification.create(
    [
      {
        hikerID: hiker._id,
        hikerName: hiker.name,
        rangerName: ranger ? ranger.name : undefined,
        trailName,
        type,
      },
    ],
    { session }
  );
  return true;
};
