// Stress test: anonymous users browsing trails. The request rate keeps rising until the server
// can't keep up. Watch p(95) per endpoint and `dropped_iterations` in the summary.
//   k6 run stress/k6/browse.js                  (peak 400 requests/s)
//   k6 run -e PEAK_RATE=100 stress/k6/browse.js (gentler)
import {
  defaultThresholds,
  weightedPick,
  listTrails,
  trailsByCategory,
  trailsByDateRange,
  freeTrails,
  virtualTrails,
  trailDetails,
  requireServer,
} from './common.js';

const PEAK = Number(__ENV.PEAK_RATE) || 400;

export const options = {
  scenarios: {
    browse: {
      // Arrival rate = requests started per second, regardless of how slow responses get.
      // This is how real traffic behaves (users don't wait for each other).
      executor: 'ramping-arrival-rate',
      startRate: 5,
      timeUnit: '1s',
      preAllocatedVUs: 50,
      maxVUs: 1000,
      stages: [
        { duration: '1m', target: Math.round(PEAK / 8) },
        { duration: '2m', target: Math.round(PEAK / 4) },
        { duration: '2m', target: Math.round(PEAK / 2) },
        { duration: '2m', target: PEAK },
        { duration: '1m', target: 0 },
      ],
    },
  },
  thresholds: {
    ...defaultThresholds,
    // One entry per endpoint, so the summary shows each one's latency separately
    'http_req_duration{name:trails_list}': ['p(95)<500'],
    'http_req_duration{name:trails_category}': ['p(95)<500'],
    'http_req_duration{name:trails_date_range}': ['p(95)<500'],
    'http_req_duration{name:trails_free}': ['p(95)<500'],
    'http_req_duration{name:trails_virtual}': ['p(95)<500'],
    'http_req_duration{name:trail_details}': ['p(95)<500'],
  },
};

export function setup() {
  requireServer();
}

export default function () {
  weightedPick([
    [40, listTrails],
    [15, trailsByCategory],
    [15, trailsByDateRange],
    [10, freeTrails],
    [5, virtualTrails],
    [15, trailDetails],
  ]);
}
