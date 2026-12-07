// Stress test: trail rangers using their dashboard (authenticated, heavier queries over
// permits and permits). Compare these latencies with browse.js: the difference is mostly indexes.
//   k6 run stress/k6/ranger.js
import {
  rangers,
  defaultThresholds,
  weightedPick,
  randomItem,
  rangerTrails,
  trailRevenue,
  trailPermits,
  requireServer,
} from './common.js';

const PEAK = Number(__ENV.PEAK_RATE) || 100;

export const options = {
  scenarios: {
    dashboards: {
      executor: 'ramping-arrival-rate',
      startRate: 2,
      timeUnit: '1s',
      preAllocatedVUs: 50,
      maxVUs: 1000,
      stages: [
        { duration: '1m', target: Math.round(PEAK / 4) },
        { duration: '2m', target: Math.round(PEAK / 2) },
        { duration: '2m', target: PEAK },
        { duration: '1m', target: 0 },
      ],
    },
  },
  thresholds: {
    ...defaultThresholds,
    'http_req_duration{name:ranger_trails}': ['p(95)<500'],
    'http_req_duration{name:trail_revenue}': ['p(95)<500'],
    'http_req_duration{name:trail_permits}': ['p(95)<500'],
  },
};

export function setup() {
  requireServer();
}

export default function () {
  const ranger = randomItem(rangers);
  weightedPick([
    [40, () => rangerTrails(ranger)],
    [30, () => trailRevenue(ranger)],
    [30, () => trailPermits(ranger)],
  ]);
}
