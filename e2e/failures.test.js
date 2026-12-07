/**
 * Failure scenarios: duplicates, poison messages, concurrent buyers, and services or the broker going down.
 * Some tests stop and start containers with docker compose, so this file takes a minute or two.
 */
const amqp = require('amqplib');
const crypto = require('crypto');
const h = require('./helpers');
const db = require('./db');

const RABBITMQ_URL =
  process.env.RABBITMQ_URL || 'amqp://trailhead:trailhead@localhost:5672';

let ranger;
let buyer;

const book = (user, trailId, items) =>
  h.api('POST', '/permits', {
    token: user.token,
    body: {
      trailID: trailId,
      name: { firstName: 'Guest', lastName: 'Buyer' },
      guestEmail: user.email,
      phoneNumber: '01012345678',
      gender: 'Male',
      permits: items,
    },
  });

const setUpTrail = async (options) => {
  const trail = await h.createTrailWithPermitType(ranger, options);
  await db.waitForInventory(trail.permitTypeId, h.waitFor);
  return trail;
};

/** Publishes a raw message straight to RabbitMQ, bypassing the services (simulates redelivery). */
const publishRaw = async (exchange, routingKey, message) => {
  const connection = await amqp.connect(RABBITMQ_URL);
  const channel = await connection.createConfirmChannel();
  channel.publish(exchange, routingKey, Buffer.from(JSON.stringify(message)), {
    persistent: true,
  });
  await channel.waitForConfirms();
  await connection.close();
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

test('last-seat race: 50 concurrent buyers, 1 seat, exactly 1 permit', async () => {
  const { trailId, permitTypeId } = await setUpTrail({ capacity: 1 });

  const responses = await Promise.all(
    Array.from({ length: 50 }, () =>
      book(buyer, trailId, [{ permitTypeID: permitTypeId, quantity: 1 }])
    )
  );

  expect(responses.filter((res) => res.status === 200)).toHaveLength(1);
  expect(responses.filter((res) => res.status === 400)).toHaveLength(49);
  expect(await db.reservedSeats(permitTypeId)).toBe(1);
});

test('a request for several permit types with one sold out holds no seats (all or nothing)', async () => {
  const { trailId, permitTypeId } = await setUpTrail({ capacity: 5 });
  await h.api('POST', '/permit-types', {
    token: ranger.token,
    body: {
      trailID: trailId,
      name: 'Overnight',
      type: 'Overnight',
      price: 500,
      capacity: 1,
      sellingStartTime: new Date(Date.now() + 60000).toISOString(),
      sellingEndTime: new Date(Date.now() + 2 * h.DAY_MS).toISOString(),
    },
  });
  const { body } = await h.api(
    'GET',
    `/rangers/trails/${trailId}/permit-types`,
    {
      token: ranger.token,
    }
  );
  const overnightId = body.data.permitTypes.find(
    (permitType) => permitType.name === 'Overnight'
  )._id;
  await db.waitForInventory(overnightId, h.waitFor);

  const res = await book(buyer, trailId, [
    { permitTypeID: permitTypeId, quantity: 2 },
    { permitTypeID: overnightId, quantity: 2 },
  ]);

  expect(res.status).toBe(400);
  expect(await db.reservedSeats(permitTypeId)).toBe(0);
  expect(await db.reservedSeats(overnightId)).toBe(0);
});

test('a message delivered twice is applied once (idempotent consumer)', async () => {
  const { trailId, permitTypeId } = await setUpTrail();
  expect(
    (await book(buyer, trailId, [{ permitTypeID: permitTypeId, quantity: 1 }]))
      .status
  ).toBe(200);

  // The same "trail closed" message (same messageId) delivered twice, as RabbitMQ may do after a failure
  const message = {
    messageId: crypto.randomUUID(),
    type: 'catalog.trail.closed',
    occurredAt: new Date().toISOString(),
    payload: { id: trailId, version: Date.now() },
  };
  await publishRaw('trailhead.events', message.type, message);
  await publishRaw('trailhead.events', message.type, message);

  const ordering = await db.database('ordering');
  await h.waitFor(async () =>
    ordering.collection('permits').findOne({
      trailID: new db.ObjectId(trailId),
      status: 'CANCELLED',
    })
  );
  await h.sleep(1500); // give the duplicate time to be (not) processed

  const notifications = await ordering
    .collection('notifications')
    .countDocuments({
      hikerID: new db.ObjectId(buyer.id),
      type: 'TRAIL_CLOSED',
      trailName: 'E2E Trail',
    });
  expect(notifications).toBe(1);
  expect(
    await ordering
      .collection('processed_messages')
      .countDocuments({ _id: `ordering:${message.messageId}` })
  ).toBe(1);

  // Clean up the buyer's notification queue for later tests
  await ordering
    .collection('notifications')
    .deleteMany({ hikerID: new db.ObjectId(buyer.id) });
});

test('a message that keeps failing is retried, then parked in the dead-letter queue', async () => {
  const before = await h.queueDepth('ordering.dlq');
  // A saga reply without a payload: the handler throws every time
  await publishRaw('trailhead.commands', 'ordering.saga.reply', {
    messageId: crypto.randomUUID(),
    type: 'ordering.saga.reply',
    occurredAt: new Date().toISOString(),
  });

  // 5 attempts, 2 s apart
  await h.waitFor(async () => (await h.queueDepth('ordering.dlq')) > before, {
    timeoutMs: 30000,
    intervalMs: 1000,
  });
  // The queue itself kept flowing: the poison message didn't block it
  expect(await h.queueDepth('ordering')).toBe(0);
});

test('with Ordering down, deleting a trail still cancels its permits once Ordering is back', async () => {
  const { trailId, permitTypeId } = await setUpTrail();
  expect(
    (await book(buyer, trailId, [{ permitTypeID: permitTypeId, quantity: 1 }]))
      .status
  ).toBe(200);

  h.compose('stop ordering');
  try {
    const deleted = await h.api('DELETE', `/rangers/trails/${trailId}`, {
      token: ranger.token,
    });
    expect(deleted.status).toBe(200);
    // The message waits for Ordering in its queue
    await h.waitFor(async () => (await h.queueDepth('ordering')) > 0);
  } finally {
    h.compose('start ordering');
    await h.waitForHealthy('ordering');
  }

  const ordering = await db.database('ordering');
  await h.waitFor(async () =>
    ordering.collection('permits').findOne({
      trailID: new db.ObjectId(trailId),
      status: 'CANCELLED',
    })
  );
  const notification = await h.waitFor(async () => {
    const res = await h.api('GET', '/notifications', { token: buyer.token });
    return res.status === 200 ? res.body.data.notification : null;
  });
  expect(notification.type).toBe('TRAIL_CLOSED');
});

test('with RabbitMQ down, writes still succeed and their events are delivered once it is back (outbox)', async () => {
  const { trailId, permitTypeId } = await setUpTrail();

  h.compose('stop rabbitmq');
  try {
    // The permit only needs Ordering's own database
    const res = await book(buyer, trailId, [
      { permitTypeID: permitTypeId, quantity: 2 },
    ]);
    expect(res.status).toBe(200);
    expect(await db.reservedSeats(permitTypeId)).toBe(2);

    // Its inventory.changed event is stored in the outbox, not lost
    const pending = await (await db.database('ordering'))
      .collection('outbox')
      .countDocuments({
        sentAt: null,
        'message.payload.permitTypeId': permitTypeId,
      });
    expect(pending).toBe(1);

    // ...so Catalog's copy hasn't caught up yet
    const { body } = await h.api(
      'GET',
      `/rangers/trails/${trailId}/permit-types`,
      {
        token: ranger.token,
      }
    );
    expect(body.data.permitTypes[0].currentReservations).toBe(0);
  } finally {
    h.compose('start rabbitmq');
  }

  // Services reconnect, the relay publishes, Catalog's copy catches up
  await h.waitFor(
    async () => {
      const { body } = await h.api(
        'GET',
        `/rangers/trails/${trailId}/permit-types`,
        { token: ranger.token }
      );
      return body.data.permitTypes[0].currentReservations === 2;
    },
    { timeoutMs: 90000, intervalMs: 1000 }
  );
});
