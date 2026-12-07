// Soak test: a realistic mix at a moderate, constant rate for a long time. Latency and errors
// should stay flat; watch the server's memory (Task Manager / `pm2 monit` / `docker stats`) for leaks.
//   k6 run stress/k6/soak.js                          (30 requests/s for 1 hour)
//   k6 run -e RATE=50 -e DURATION=3h stress/k6/soak.js
import {
  rangers,
  users,
  defaultThresholds,
  weightedPick,
  randomItem,
  listTrails,
  trailsByCategory,
  trailsByDateRange,
  trailDetails,
  rangerTrails,
  trailRevenue,
  notifications,
  requireServer,
} from './common.js';

export const options = {
  scenarios: {
    soak: {
      executor: 'constant-arrival-rate',
      rate: Number(__ENV.RATE) || 30,
      timeUnit: '1s',
      duration: __ENV.DURATION || '1h',
      preAllocatedVUs: 50,
      maxVUs: 500,
    },
  },
  thresholds: defaultThresholds,
};

export function setup() {
  requireServer();
}

export default function () {
  weightedPick([
    [35, listTrails],
    [10, trailsByCategory],
    [10, trailsByDateRange],
    [15, trailDetails],
    [10, () => rangerTrails(randomItem(rangers))],
    [5, () => trailRevenue(randomItem(rangers))],
    // Clients poll for notifications
    [15, () => notifications(randomItem(users))],
  ]);
}
