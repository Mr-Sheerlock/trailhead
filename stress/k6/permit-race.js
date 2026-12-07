// Correctness test under concurrency: 50 users try to buy the same last seat (capacity 1)
// at the same moment. Exactly one should succeed. Reset before each run:
//   npm run stress:reset-race && k6 run stress/k6/permit-race.js
import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate } from 'k6/metrics';
import { BASE_URL, RACE, authParams, requireServer, users } from './common.js';

const successfulPermits = new Counter('successful_permits');
// Every purchase must end as "booked" (200) or "sold out" (400). Anything else (e.g. no server,
// 500s) means the test didn't really run, so it must not count as a pass.
const answeredPurchases = new Rate('answered_purchases');
const BUYERS = Number(__ENV.BUYERS) || 50;

export const options = {
  scenarios: {
    race: {
      // Every virtual user starts at once and makes exactly one purchase
      executor: 'per-vu-iterations',
      vus: BUYERS,
      iterations: 1,
      maxDuration: '1m',
    },
  },
  thresholds: {
    // The point of the test: no more seats sold than exist
    successful_permits: [`count<=${RACE.capacity}`],
    answered_purchases: ['rate==1'],
  },
};

export function setup() {
  requireServer();
}

export default function () {
  const user = users[(__VU - 1) % users.length];
  const res = http.post(
    `${BASE_URL}/api/v1/permits`,
    JSON.stringify({
      trailID: RACE.trailID,
      name: { firstName: 'Race', lastName: 'Buyer' },
      guestEmail: user.email,
      phoneNumber: '01012345678',
      gender: 'Male',
      permits: [{ permitTypeID: RACE.permitTypeID, quantity: 1 }],
    }),
    authParams(user.token, { tags: { name: 'permit' } })
  );

  if (res.status === 200) successfulPermits.add(1);
  // 400 = sold out (rejected by the capacity check), which is the expected outcome for all but one buyer
  const answered = res.status === 200 || res.status === 400;
  answeredPurchases.add(answered);
  check(res, { 'booked or sold out': () => answered });
}

// Runs once after all purchases: compare what was actually sold with the permit's counter.
// Count the permits themselves: under a race, the counter can be wrong too (lost updates),
// so `currentReservations <= capacity` alone can pass while seats are oversold.
export function teardown() {
  const ranger = authParams(RACE.rangerToken);
  const permitTypeRes = http.get(
    `${BASE_URL}/api/v1/rangers/trails/${RACE.trailID}/permit-types`,
    ranger
  );
  const permitsRes = http.get(
    `${BASE_URL}/api/v1/trails/${RACE.trailID}/permits?limit=1000`,
    ranger
  );
  if (permitTypeRes.status !== 200 || permitsRes.status !== 200) {
    console.error(
      `Couldn't read the race results (status ${permitTypeRes.status} / ${permitsRes.status}).`
    );
    return;
  }
  const permitType = permitTypeRes.json('data.permitTypes.0');
  const permits = permitsRes.json('data.permits');
  const seatsSold = permits.reduce((sum, permit) => sum + permit.quantity, 0);

  console.log(
    `capacity=${permitType.capacity}, seats actually booked=${seatsSold}, ` +
      `permitType.currentReservations=${permitType.currentReservations}`
  );
  check(null, {
    'not oversold (permits <= capacity)': () =>
      seatsSold <= permitType.capacity,
    'counter matches permits (no lost updates)': () =>
      permitType.currentReservations === seatsSold,
  });
}
