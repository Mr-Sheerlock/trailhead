/**
 * Read-only access to the services' databases, for assertions the public API can't express
 * (e.g. exact seat counts in Ordering, or a saga's final state).
 */
const { MongoClient, ObjectId } = require('mongodb');

const MONGO_URL =
  process.env.MONGO_URL || 'mongodb://localhost:27018/?directConnection=true';

let client;

const connect = async () => {
  if (!client) client = await MongoClient.connect(MONGO_URL);
  return client;
};

/** @param {'identity'|'catalog'|'ordering'} service */
const database = async (service) =>
  (await connect()).db(`trailhead_${service}`);

/** Seats currently reserved for a permit type, according to Ordering (the owner). */
const reservedSeats = async (permitTypeId) => {
  const inventory = await (await database('ordering'))
    .collection('inventory')
    .findOne({ _id: new ObjectId(permitTypeId) });
  return inventory ? inventory.currentReservations : null;
};

/** Waits until Ordering has the inventory for a permit type (it arrives by event from Catalog). */
const waitForInventory = async (permitTypeId, waitFor) =>
  waitFor(async () => (await reservedSeats(permitTypeId)) !== null);

const close = async () => {
  if (client) await client.close();
  client = null;
};

module.exports = { database, reservedSeats, waitForInventory, close, ObjectId };
