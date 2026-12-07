/**
 * Saga 1 (orchestrated by Ordering): permit with a pass code.
 * Ordering reserves seats; Catalog reserves a use of the code; either confirms or compensates.
 */
const h = require('./helpers');
const db = require('./db');

let ranger;
let buyer;

const createPassCode = (trailId, fields) =>
  h.api('POST', '/passcodes', {
    token: ranger.token,
    body: { trailID: trailId, discountOrPercentage: false, ...fields },
  });

const passCodeUses = async (trailId, codeName) => {
  const { body } = await h.api('GET', `/trails/${trailId}/passcodes`, {
    token: ranger.token,
  });
  return body.data.passcodes.find((passCode) => passCode.codeName === codeName)
    .uses;
};

const book = (trailId, permitTypeId, extra = {}) =>
  h.api('POST', '/permits', {
    token: buyer.token,
    body: {
      trailID: trailId,
      name: { firstName: 'Guest', lastName: 'Buyer' },
      guestEmail: buyer.email,
      phoneNumber: '01012345678',
      gender: 'Male',
      permits: [{ permitTypeID: permitTypeId, quantity: 1 }],
      ...extra,
    },
  });

/** A published trail with one permit type, ready for permits in Ordering. */
const setUpTrail = async (options) => {
  const trail = await h.createTrailWithPermitType(ranger, options);
  await db.waitForInventory(trail.permitTypeId, h.waitFor);
  return trail;
};

beforeAll(async () => {
  [ranger, buyer] = await Promise.all([
    h.createUser('Ranger'),
    h.createUser('Buyer'),
  ]);
  await h.waitForUserCopy(ranger.token);
  await h.waitFor(
    async () =>
      (await h.api('GET', '/notifications', { token: buyer.token })).status !==
      401
  );
});

afterAll(() => db.close());

test('a valid pass code is applied and its use is counted', async () => {
  const { trailId, permitTypeId } = await setUpTrail({ price: 100 });
  await createPassCode(trailId, { codeName: 'TEN', percentage: 10, limits: 5 });

  const res = await book(trailId, permitTypeId, { passCode: 'TEN' });

  expect(res.status).toBe(200);
  expect(res.body.totalPrice).toBe(90);
  expect(res.body.data[0].status).toBe('CONFIRMED');
  expect(await passCodeUses(trailId, 'TEN')).toBe(1);
  expect(await db.reservedSeats(permitTypeId)).toBe(1);
});

test('an unknown pass code is rejected and the seats are released (compensation)', async () => {
  const { trailId, permitTypeId } = await setUpTrail();

  const res = await book(trailId, permitTypeId, { passCode: 'NOPE' });

  expect(res.status).toBe(404);
  expect(res.body.message).toBe('Invalid pass code provided!');
  expect(await db.reservedSeats(permitTypeId)).toBe(0);
});

test('a pass code shared by 20 concurrent buyers is used exactly up to its limit', async () => {
  const { trailId, permitTypeId } = await setUpTrail({ capacity: 50 });
  await createPassCode(trailId, {
    codeName: 'FIVE',
    percentage: 50,
    limits: 5,
  });

  const responses = await Promise.all(
    Array.from({ length: 20 }, () =>
      book(trailId, permitTypeId, { passCode: 'FIVE' })
    )
  );

  const statuses = responses.map((res) => res.status);
  expect(statuses.filter((status) => status === 200)).toHaveLength(5);
  expect(statuses.filter((status) => status === 400)).toHaveLength(15);
  responses
    .filter((res) => res.status === 400)
    .forEach((res) =>
      expect(res.body.message).toBe(
        'This pass code has reached its usage limit'
      )
    );
  expect(await passCodeUses(trailId, 'FIVE')).toBe(5);
  // Only the 5 successful permits still hold seats: the other 15 were released
  expect(await db.reservedSeats(permitTypeId)).toBe(5);
});

test('with Catalog down, the permit times out, is compensated, and the pass code use is never leaked', async () => {
  const { trailId, permitTypeId } = await setUpTrail();
  await createPassCode(trailId, {
    codeName: 'LATE',
    percentage: 10,
    limits: 5,
  });

  h.compose('stop catalog');
  try {
    const started = Date.now();
    const res = await book(trailId, permitTypeId, { passCode: 'LATE' });
    const elapsed = Date.now() - started;

    expect(res.status).toBe(503);
    expect(elapsed).toBeLessThan(10000);
    // Compensated: the seat is free again
    expect(await db.reservedSeats(permitTypeId)).toBe(0);
  } finally {
    h.compose('start catalog');
    await h.waitForHealthy('catalog');
  }

  const saga = await (await db.database('ordering'))
    .collection('sagas')
    .findOne({ trailID: new db.ObjectId(trailId) });
  expect(saga).toMatchObject({ status: 'COMPENSATED', reason: 'timeout' });

  // Catalog now processes the queued "reserve" and "release" commands, in that order:
  // it takes a use, then gives it back. The saga ends RELEASED, with no use leaked.
  const catalog = await db.database('catalog');
  const reservation = await h.waitFor(() =>
    catalog
      .collection('pass_code_reservations')
      .findOne({ _id: saga._id, status: 'RELEASED' })
  );
  expect(reservation.status).toBe('RELEASED');
  expect(await passCodeUses(trailId, 'LATE')).toBe(0);
});
