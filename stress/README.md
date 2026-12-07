# Stress testing Trailhead

A kit for seeing how the system behaves under load: a bulk data seeder and [k6](https://k6.io) scenarios
that run against the gateway. Nothing here changes the application.

```
stress/
├── seed-bulk.js        # ~5k trails, ~11k permit types, ~100k permits, 500 users + fixtures.json
├── fixtures.json       # (generated, git-ignored) pre-signed JWTs and IDs used by the scripts
└── k6/
    ├── common.js       # shared config, thresholds, request helpers
    ├── browse.js       # anonymous browsing, ramping up to 400 req/s
    ├── auth.js         # logins (bcrypt), ramping up to 40 req/s
    ├── ranger.js       # authenticated ranger dashboards, up to 100 req/s
    ├── permit-race.js  # 50 hikers, 1 permit left: correctness under concurrency
    └── soak.js         # realistic mix at 30 req/s for 1 hour
```

## 1. Prerequisites

- **k6**: `winget install k6 --source winget` (or `choco install k6`), then check with `k6 version`.
- The stack running (`npm install`, then `npm run up` in the repository root).

## 2. Run it

The seeder writes to **separate databases**, `trailhead_stress_identity`, `_catalog` and `_ordering`, on
the stack's MongoDB (`localhost:27018`). It drops and recreates them, and refuses to run on any prefix that
doesn't contain "stress", so your normal data is never touched. Besides each service's own data, it writes
the copies each service would normally receive by events (users, trails, permit types, seat counts).

```powershell
npm run stress:seed

# Restart the services on the stress databases
$env:DB_PREFIX = 'trailhead_stress'
docker compose up -d --force-recreate identity catalog ordering

npm run stress:browse      # or stress:auth, stress:ranger, stress:race, stress:soak
k6 run -e PEAK_RATE=100 stress/k6/browse.js   # overrides: PEAK_RATE, BUYERS (race), RATE and DURATION (soak)

# Back to the normal databases afterwards
Remove-Item Env:DB_PREFIX
docker compose up -d --force-recreate identity catalog ordering
```

- Every scenario first checks that the API is up **and** serving the seeded data, and stops with a clear
  message if not (usually: the services weren't restarted with `DB_PREFIX`).
- `stress:race` resets the race permit type first (`npm run stress:reset-race`), so it can be re-run.
- The seeder pre-signs the fixtures' tokens with docker-compose's default JWT secret. If you set
  `JWT_SECRET` for the services, set the same `JWT_SECRET` when seeding.
- Seed size is configurable: `STRESS_USERS`, `STRESS_TRAILS`, `STRESS_PERMITS`. Point k6 elsewhere with
  `-e BASE_URL=http://host:port` (default: the gateway on `http://localhost:4000`).

## 3. Reading k6 results

| Metric | Meaning |
|---|---|
| `http_req_duration` `p(95)` | 95% of requests were faster than this. **Watch percentiles, not the average.** |
| `http_req_duration{name:...}` | The same, per endpoint (requests are tagged by name in `common.js`) |
| `http_req_failed` | Share of requests with an unexpected status |
| `dropped_iterations` | Arrival-rate scenarios only: requests k6 *couldn't start* because all VUs were stuck waiting. The system has fallen behind. |
| `vus` / `vus_max` | How many virtual users k6 needed. It climbs as responses slow down. |
| ✓ / ✗ next to thresholds | Pass/fail against the targets (`p(95) < 500ms`, `< 1%` errors). The exit code is non-zero if any fail. |

The scripts use **arrival-rate** executors: they start N requests per second regardless of how slow the
system gets, like real hikers who don't wait for each other. With closed VU loops, a slow system would
quietly receive fewer requests and look healthier than it is.

`permit-race.js` doesn't measure speed. Its teardown counts the permits actually issued for the
capacity-1 permit type (it should be exactly 1, never more) and checks that the seat counter agrees.

## 4. Watching the system while a test runs

- **Containers**: `docker stats` shows CPU and memory per service. A Node service can only use one core.
- **RabbitMQ**: http://localhost:15672, Queues tab. Queue depth climbing means a consumer can't keep up;
  anything in a `.dlq` queue failed 5 times.
- **MongoDB**, in `mongosh "mongodb://localhost:27018/trailhead_stress_catalog?directConnection=true"`
  (or `_ordering`):
  ```js
  db.setProfilingLevel(1, { slowms: 50 })                 // log queries slower than 50 ms
  db.system.profile.find().sort({ millis: -1 }).limit(5)  // the worst ones
  db.permit_types.find({ trailID: ObjectId("...") }).explain("executionStats")  // COLLSCAN = no index used
  ```

## 5. Experiments to try

Form a hypothesis, change **one thing**, re-run the **same** scenario, compare. Run each test 2–3 times;
the first run warms caches. Measured numbers to compare against are in the main
[README](../README.md#performance-and-isolation).

1. **Indexes.** `permit_types.trailID` (Catalog) and `permits.trailID` / `permits.permitTypeID` (Ordering)
   have no indexes, so lookups scan whole collections. In mongosh:
   ```js
   // trailhead_stress_catalog
   db.permit_types.createIndex({ trailID: 1 })
   // trailhead_stress_ordering
   db.permits.createIndex({ trailID: 1 })
   db.permits.createIndex({ permitTypeID: 1 })
   ```
   Then re-run `ranger.js` and `browse.js`, and watch `trails_free` especially. Drop them again with
   `dropIndex` to compare. (To keep them for good, declare them in the schemas.)
2. **Login isolation.** Run `auth.js` and `browse.js` at the same time. Identity's CPU climbs in
   `docker stats`, while browsing (Catalog) barely moves: password hashing has its own process.
3. **Cheaper hashing.** Temporarily lower the cost in `identity/models/userModel.js`
   (`bcrypt.hash(this.password, 12)` → `10`) and reseed. Every step down roughly halves login time. It's a
   security trade-off, which is why real systems scale out instead.
4. **Break the race on purpose.** `ordering/inventory.js` reserves seats with one atomic, conditional
   update (`findOneAndUpdate` matching only while `currentReservations + quantity <= capacity`). Replace it
   with read → add in memory → save, rebuild, and re-run `stress:race`: several hikers now "win" the last
   permit (lost updates). Put it back afterwards.
5. **Stop a service mid-test.** While `ranger.js` runs, `docker compose stop ordering`. Ranger dashboards
   keep answering, with `totalprice: null` instead of the revenue (API composition with a fallback), while
   permit endpoints return 502. Start it again and watch it catch up on its queue.
6. **Write-on-read.** Every `GET /trails` first runs an `updateMany`
   (`Trail.makeDuePrivateTrailsPublic`). Move it to a timer and compare `browse.js`.
7. **Deep pagination.** Request `?page=200`. `skip()` still walks all the skipped documents.

## 6. Caveats

- Running k6 and the stack on the **same machine** makes them compete for CPU, so numbers are pessimistic
  and noisy. Use them to compare before and after a change, not as absolute capacity.
- Don't stress test third-party services (Cloudinary, SendGrid, Google, Facebook). The scenarios never
  upload images or use OAuth, and every email goes to Mailpit.
- Clean up: `npm run reset` deletes all the stack's data, including the stress databases.
