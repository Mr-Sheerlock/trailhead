/**
 * Bulk seeder for stress testing. Generates a realistic volume of users, trails, permit types and permits,
 * plus a capacity-1 "race" permit type, writes them into each service's own database (with the copies each
 * service would normally receive by events), and writes stress/fixtures.json (pre-signed JWTs and IDs) for
 * the k6 scripts.
 *
 * Usage (from the repo root):
 *   npm run stress:seed          # drop + reseed the stress databases
 *   npm run stress:reset-race    # only reset the race permit type (after permit-race.js)
 *
 * Configuration (environment variables):
 *   STRESS_MONGO      default mongodb://127.0.0.1:27018/?directConnection=true (the docker-compose MongoDB)
 *   STRESS_PREFIX     default trailhead_stress: databases trailhead_stress_identity, _catalog and _ordering.
 *                     Must contain "stress", because these databases get dropped.
 *   JWT_SECRET        must match docker-compose's JWT_SECRET (default local-dev-secret-change-me)
 *   STRESS_USERS      default 500     (the first 10% are rangers)
 *   STRESS_TRAILS     default 5000
 *   STRESS_PERMITS    default 100000  (approximate)
 *
 * Documents are inserted with the raw driver for speed, so Mongoose validation and hooks are skipped; the
 * generator produces data that is consistent by construction (reservation counts and each trail's
 * permitsIssued match the permits).
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const MONGO =
  process.env.STRESS_MONGO ||
  'mongodb://127.0.0.1:27018/?directConnection=true';
const PREFIX = process.env.STRESS_PREFIX || 'trailhead_stress';
const JWT_SECRET = process.env.JWT_SECRET || 'local-dev-secret-change-me';
const USERS = Number(process.env.STRESS_USERS) || 500;
const TRAILS = Number(process.env.STRESS_TRAILS) || 5000;
const PERMITS = Number(process.env.STRESS_PERMITS) || 100000;
const PASSWORD = 'password123';
const FIXTURES_PATH = path.join(__dirname, 'fixtures.json');
const BATCH_SIZE = 10000;

const DAY_MS = 24 * 60 * 60 * 1000;
const YOSEMITE_VALLEY = [-119.5383, 37.7456]; // [longitude, latitude], the API's default search point
const CATEGORIES = ['Day hike', 'Backcountry', 'Campsite'];
const { ObjectId } = mongoose.Types;

// ------------------------------ random helpers ------------------------------
const randInt = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;
const pick = (array) => array[randInt(0, array.length - 1)];
const chance = (probability) => Math.random() < probability;
const daysFromNow = (days) => new Date(Date.now() + days * DAY_MS);
// Same as Catalog's Trail.hashPassword (SHA-256 hex)
const hashPassword = (value) =>
  crypto.createHash('sha256').update(value).digest('hex');

/** 85% of trails within ~20 km of Yosemite Valley (inside the API's 50 km search radius), the rest far away. */
const randomCoordinates = () =>
  chance(0.85)
    ? [
        YOSEMITE_VALLEY[0] + (Math.random() - 0.5) * 0.4,
        YOSEMITE_VALLEY[1] + (Math.random() - 0.5) * 0.4,
      ]
    : [randInt(-170, 170) + Math.random(), randInt(-60, 60) + Math.random()];

/** 40% in season now, 30% upcoming seasons, 30% past seasons. */
const randomSeasonDates = () => {
  const roll = Math.random();
  if (roll < 0.4)
    return {
      startDate: daysFromNow(-randInt(0, 60)),
      endDate: daysFromNow(randInt(1, 90)),
    };
  if (roll < 0.7) {
    const startDate = daysFromNow(randInt(1, 180));
    return {
      startDate,
      endDate: new Date(startDate.getTime() + randInt(1, 7) * DAY_MS),
    };
  }
  const endDate = daysFromNow(-randInt(1, 365));
  return {
    startDate: new Date(endDate.getTime() - randInt(1, 7) * DAY_MS),
    endDate,
  };
};

const signToken = (id) => jwt.sign({ id }, JWT_SECRET, { expiresIn: '7d' });

// ------------------------------ generators ------------------------------
const makeUsers = (passwordHash) =>
  Array.from({ length: USERS }, (_, i) => ({
    _id: new ObjectId(),
    name: { firstName: 'Stress', lastName: 'Hiker' },
    email: `stress${i}@stress.test`,
    password: passwordHash,
    accountConfirmation: true,
    // Before the tokens' iat, so `protect` accepts them
    passwordChangedAt: daysFromNow(-1),
    location: { type: 'Point', coordinates: YOSEMITE_VALLEY },
    locationName: 'Yosemite Valley Visitor Center',
  }));

const makeTrails = (rangers) =>
  Array.from({ length: TRAILS }, (_, i) => {
    const isRestricted = chance(0.05);
    return {
      _id: new ObjectId(),
      name: `Stress Trail ${i}`,
      ...randomSeasonDates(),
      img_url: '',
      location: { type: 'Point', coordinates: randomCoordinates() },
      locationName: `Trailhead ${i}`,
      category: pick(CATEGORIES),
      description: `Generated trail number ${i} for load testing.`,
      tags: [
        'stress',
        pick(['lakes', 'summit', 'forest', 'canyon', 'waterfall']),
      ],
      virtual: chance(0.1),
      draft: chance(0.05),
      privacy: isRestricted,
      password: isRestricted ? hashPassword(PASSWORD) : null,
      goPublicDate:
        isRestricted && chance(0.5) ? daysFromNow(randInt(1, 30)) : undefined,
      permitsIssued: 0,
      rangerID: rangers[i % rangers.length]._id,
    };
  });

const makePermitTypes = (trails) =>
  trails.flatMap((trail) => {
    const types = [
      { name: 'Day use', type: 'Day use', price: randInt(5, 30) },
      { name: 'Overnight', type: 'Overnight', price: randInt(20, 80) },
    ];
    if (chance(0.2))
      types.push({ name: 'Free day use', type: 'Day use', price: 0 });
    return types.map((permitType) => ({
      _id: new ObjectId(),
      ...permitType,
      capacity: randInt(50, 500),
      currentReservations: 0,
      sellingStartTime: new Date(trail.startDate.getTime() - 30 * DAY_MS),
      sellingEndTime: trail.endDate,
      trailID: trail._id,
    }));
  });

/** Spreads ~PERMITS permits over the permit types, never exceeding a permit type's capacity. */
const makePermits = (permitTypes, trailsById, users) => {
  const eligible = permitTypes.filter(
    (permitType) => !trailsById.get(String(permitType.trailID)).draft
  );
  const averagePerPermitType = PERMITS / Math.max(eligible.length, 1);
  const permits = [];

  eligible.forEach((permitType) => {
    const trail = trailsById.get(String(permitType.trailID));
    const count = randInt(0, Math.round(averagePerPermitType * 2));
    for (let i = 0; i < count; i += 1) {
      const quantity = randInt(1, 3);
      if (permitType.currentReservations + quantity > permitType.capacity)
        break;
      permitType.currentReservations += quantity;
      trail.permitsIssued += quantity;
      const user = pick(users);
      permits.push({
        name: user.name,
        gender: pick(['Male', 'Female']),
        phoneNumber: `010${randInt(10000000, 99999999)}`,
        guestEmail: user.email,
        price: permitType.price,
        purchasedOn: new Date(
          Math.min(
            Date.now(),
            permitType.sellingStartTime.getTime() + randInt(0, 30) * DAY_MS
          )
        ),
        quantity,
        status: 'CONFIRMED',
        userID: user._id,
        permitTypeID: permitType._id,
        trailID: trail._id,
      });
    }
  });
  return permits;
};

// ------------------------------ race fixture ------------------------------
const RACE_TRAIL_NAME = 'Stress Race Trail';

/** A published trail with a single capacity-1 permit type, for permit-race.js. */
const makeRaceFixture = (ranger) => {
  const trail = {
    _id: new ObjectId(),
    name: RACE_TRAIL_NAME,
    startDate: daysFromNow(-1),
    endDate: daysFromNow(30),
    img_url: '',
    location: { type: 'Point', coordinates: YOSEMITE_VALLEY },
    locationName: 'Race Trailhead',
    category: 'Day hike',
    tags: [],
    draft: false,
    privacy: false,
    password: null,
    permitsIssued: 0,
    rangerID: ranger._id,
  };
  const permitType = {
    _id: new ObjectId(),
    name: 'Last Permit',
    type: 'Day use',
    price: 10,
    capacity: 1,
    currentReservations: 0,
    sellingStartTime: daysFromNow(-1),
    sellingEndTime: daysFromNow(30),
    trailID: trail._id,
  };
  return { trail, permitType };
};

/** Everything the scenarios need. */
const generateDataset = async () => {
  // Hashing once and reusing the hash keeps seeding fast (bcrypt is deliberately slow)
  const users = makeUsers(await bcrypt.hash(PASSWORD, 12));
  const rangers = users.slice(0, Math.max(1, Math.floor(USERS / 10)));
  const trails = makeTrails(rangers);
  const trailsById = new Map(trails.map((trail) => [String(trail._id), trail]));
  const permitTypes = makePermitTypes(trails);
  const permits = makePermits(permitTypes, trailsById, users);
  const race = makeRaceFixture(rangers[0]);
  trails.push(race.trail);
  permitTypes.push(race.permitType);
  return { users, rangers, trails, permitTypes, permits, race };
};

// ------------------------------ writers ------------------------------
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Drops a database and waits until it's really gone. On a replica set the drop completes in the
 * background, and creating collections before then fails with DatabaseDropPending.
 * @param {import('mongodb').Db} database
 */
const dropDatabase = async (database) => {
  await database.dropDatabase();
  // The database vanishes from listDatabases before the drop has finished, so probe instead:
  // creating a collection only succeeds once the drop is complete.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop
      await database.createCollection('_drop_probe');
      // eslint-disable-next-line no-await-in-loop
      await database.dropCollection('_drop_probe');
      return;
    } catch (err) {
      if (err.codeName !== 'DatabaseDropPending') throw err;
      // eslint-disable-next-line no-await-in-loop
      await sleep(100);
    }
  }
  throw new Error(`Timed out waiting for ${database.databaseName} to drop`);
};

const insertRaw = async (collection, docs) => {
  for (let i = 0; i < docs.length; i += BATCH_SIZE) {
    // eslint-disable-next-line no-await-in-loop
    await collection.insertMany(docs.slice(i, i + BATCH_SIZE), {
      ordered: false,
    });
  }
};

const serviceDatabases = () => {
  const client = mongoose.connection.getClient();
  return {
    identity: client.db(`${PREFIX}_identity`),
    catalog: client.db(`${PREFIX}_catalog`),
    ordering: client.db(`${PREFIX}_ordering`),
  };
};

/** What Catalog and Ordering normally learn about a user from Identity's events. */
const userCopy = (user) => ({
  _id: user._id,
  name: user.name,
  email: user.email,
  passwordChangedAt: user.passwordChangedAt,
  accountConfirmation: true,
  version: 1,
});

/**
 * Each service's own data in its own database, plus the copies it would normally receive by events
 * (users everywhere; trails and permit types in Ordering; seat counts in Catalog).
 */
const writeDatabases = async ({ users, trails, permitTypes, permits }) => {
  const dbs = serviceDatabases();
  await Promise.all(Object.values(dbs).map(dropDatabase));

  // Identity owns users
  await insertRaw(dbs.identity.collection('users'), users);

  // Catalog owns trails and permit types (with its copy of the seat counts)
  await insertRaw(dbs.catalog.collection('trails'), trails);
  await insertRaw(
    dbs.catalog.collection('permit_types'),
    permitTypes.map((permitType) => ({ ...permitType, inventoryVersion: 0 }))
  );
  await insertRaw(dbs.catalog.collection('user_replicas'), users.map(userCopy));
  await dbs.catalog.collection('trails').createIndex({ location: '2dsphere' });

  // Ordering owns the seat inventory and permits, with copies of trails and permit types
  await insertRaw(
    dbs.ordering.collection('inventory'),
    permitTypes.map((permitType) => ({
      _id: permitType._id,
      trailID: permitType.trailID,
      name: permitType.name,
      type: permitType.type,
      price: permitType.price,
      capacity: permitType.capacity,
      sellingStartTime: permitType.sellingStartTime,
      sellingEndTime: permitType.sellingEndTime,
      currentReservations: permitType.currentReservations,
      version: 1,
      inventoryVersion: 0,
    }))
  );
  await insertRaw(
    dbs.ordering.collection('trail_copies'),
    trails.map((trail) => ({
      _id: trail._id,
      name: trail.name,
      rangerID: trail.rangerID,
      draft: trail.draft,
      startDate: trail.startDate,
      endDate: trail.endDate,
      deleted: false,
      version: 1,
    }))
  );
  await insertRaw(dbs.ordering.collection('permits'), permits);
  await insertRaw(
    dbs.ordering.collection('user_replicas'),
    users.map(userCopy)
  );
};

/** Writes stress/fixtures.json: pre-signed tokens and ids for the k6 scenarios. */
const writeFixtures = ({ users, rangers, trails, race }) => {
  const publicTrailIDs = trails
    .filter((trail) => !trail.draft && !trail.privacy)
    .map((trail) => String(trail._id));
  const trailsByRanger = new Map();
  trails
    .filter((trail) => !trail.draft)
    .forEach((trail) => {
      const key = String(trail.rangerID);
      if (!trailsByRanger.has(key)) trailsByRanger.set(key, []);
      trailsByRanger.get(key).push(String(trail._id));
    });

  const fixtures = {
    generatedAt: new Date().toISOString(),
    password: PASSWORD,
    users: users.map((user) => ({
      email: user.email,
      token: signToken(user._id),
    })),
    rangers: rangers.map((ranger) => ({
      email: ranger.email,
      token: signToken(ranger._id),
      trailIDs: (trailsByRanger.get(String(ranger._id)) || []).slice(0, 20),
    })),
    trailIDs: publicTrailIDs.slice(0, 1000),
    race: {
      trailID: String(race.trail._id),
      permitTypeID: String(race.permitType._id),
      capacity: race.permitType.capacity,
      rangerToken: signToken(rangers[0]._id),
    },
  };
  fs.writeFileSync(FIXTURES_PATH, JSON.stringify(fixtures, null, 2));
};

// ------------------------------ race reset ------------------------------
const resetRace = async () => {
  const dbs = serviceDatabases();
  const trail = await dbs.catalog
    .collection('trails')
    .findOne({ name: RACE_TRAIL_NAME });
  if (!trail) {
    throw new Error('No race trail found: run `npm run stress:seed` first.');
  }
  const { deletedCount } = await dbs.ordering
    .collection('permits')
    .deleteMany({ trailID: trail._id });
  await dbs.ordering
    .collection('inventory')
    .updateMany({ trailID: trail._id }, { $set: { currentReservations: 0 } });
  await dbs.catalog
    .collection('permit_types')
    .updateMany({ trailID: trail._id }, { $set: { currentReservations: 0 } });
  console.log(`Race permit type reset (removed ${deletedCount} permits).`);
};

// ------------------------------ main ------------------------------
const seed = async () => {
  const started = Date.now();
  console.log(
    `Generating ${USERS} users, ${TRAILS} trails, ~${PERMITS} permits...`
  );
  const data = await generateDataset();
  await writeDatabases(data);
  writeFixtures(data);

  console.log(
    `Inserted ${data.users.length} users, ${data.trails.length} trails, ` +
      `${data.permitTypes.length} permit types, ${
        data.permits.length
      } permits in ${((Date.now() - started) / 1000).toFixed(1)}s.`
  );
  console.log(
    `Fixtures written to ${path.relative(process.cwd(), FIXTURES_PATH)}`
  );
  console.log(
    `Now (re)start the services on this data:\n` +
      `  DB_PREFIX=${PREFIX} docker compose up -d --force-recreate identity catalog ordering`
  );
};

if (require.main === module) {
  if (!/stress/i.test(PREFIX)) {
    console.error(
      `Refusing to run: the database prefix "${PREFIX}" must contain "stress" (those databases get dropped).`
    );
    process.exit(1);
  }

  mongoose
    .connect(MONGO)
    .then(() => (process.argv.includes('--reset-race') ? resetRace() : seed()))
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => mongoose.disconnect());
}
