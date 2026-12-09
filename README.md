# Trailhead

**Permits for scarce wilderness hikes and campsites.** Rangers publish trails and campsites with a
permit season, permit types (day use, overnight) with a fixed capacity, and discount pass codes. Hikers
search by location, category and dates, and reserve permits.

It's the kind of system that's hard to get right:

- **Permit-release spikes.** Popular permits sell out in seconds, and many hikers try to reserve the
  last one at the same moment. No permit type may ever be oversold.
- **Capped pass codes.** A pass code can be used only N times, but codes live in one service and seats
  in another.
- **Trail closures.** A wildfire closes a trail: every permit for it must be cancelled and every hiker
  notified, even if part of the system is down when it happens.

Trailhead is three Node.js microservices behind a gateway, talking over RabbitMQ. It uses a transactional
outbox, idempotent consumers and two sagas, and every failure case above has an automated test.

- [Architecture](#architecture)
- [API](#api)
- [Running it](#running-it)
- [How the services talk](#how-the-services-talk)
- [Saga 1: a permit with a pass code](#saga-1-a-permit-with-a-pass-code-orchestration)
- [Saga 2: closing a trail](#saga-2-closing-a-trail-choreography)
- [Tests](#tests)
- [Performance and isolation](#performance-and-isolation)
- [Trade-offs and known limitations](#trade-offs-and-known-limitations)
- [Where things are](#where-things-are)

## Architecture

```mermaid
flowchart LR
    client([Client]) --> gateway[Gateway :4000<br/>routes /api/v1]
    gateway --> identity[Identity]
    gateway --> catalog[Catalog]
    gateway --> ordering[Ordering]
    catalog -. "revenue (HTTP, 1 s timeout)" .-> ordering
    identity --- idb[(trailhead_identity)]
    catalog --- cdb[(trailhead_catalog)]
    ordering --- odb[(trailhead_ordering)]
    identity -- events --> mq{{RabbitMQ}}
    catalog <-- events and commands --> mq
    ordering <-- events and commands --> mq
```

Each service has **its own database**, and no service reads another's. What a service needs from another,
it either keeps as a **local copy** updated by events, or (in one place) asks for over HTTP.

| Service | Owns (the only writer) | Keeps copies of (from events) |
|---|---|---|
| **Identity** | users, signup/login, email confirmation, password resets, OAuth; signs JWTs | nothing |
| **Catalog** | trails (incl. geo search), permit types, pass codes and their usage | users (auth); seat counts (display only) |
| **Ordering** | **seat inventory**, permits, notifications, pass-code sagas | users (auth, hiker lookup); trails; permit types (price, capacity) |

**Why seat inventory lives in Ordering.** "Never issue more permits than a permit type's capacity" must be
checked and enforced in a single atomic operation. That is only possible in one database, next to the
permits it protects. If inventory stayed with permit types in Catalog, every reservation would be a
distributed transaction, and overselling would depend on two services agreeing.

**Gateway.** A thin router with no business logic (`gateway/routes.js`). It sends `/trails/:id/permits`
and `/trails/:id/revenue` to Ordering and every other `/trails` URL to Catalog. If a service is down, it
returns a JSON 502.

**Auth.** Identity signs JWTs. Catalog and Ordering verify them locally with the shared secret, then check
their own copy of the users: does the user exist, and was the password changed after the token was issued?
No request ever calls Identity, and a password change still invalidates old tokens everywhere within
milliseconds (covered by a contract test).

## API

All paths are under `http://localhost:4000/api/v1`. Send the JWT as `Authorization: Bearer <token>`.

| Service | Endpoints |
|---|---|
| Identity | `POST /signup`, `GET /signup-confirm/:token`, `POST /login`, `GET /logout`, `POST /forgotpassword`, `PATCH /resetpassword`, `PATCH /updatepassword`, `/oauth/*` (Google, Facebook) |
| Catalog (public) | `GET /trails` with `?category=`, `?startDate=&endDate=`, `?free=true`, `?virtual=true`, `?location=lng,lat`, `?page=`; `GET /trails/:id`; `POST /trails/:id` (a restricted trail, with its password) |
| Catalog (rangers) | `POST /trails`, `PATCH /trails/:id` (publish with `draft: false`), `GET /trails/:id/permit-types`, `POST /permit-types`, `PATCH /permit-types/:id`, `GET /trails/:id/passcodes`, `POST /passcodes`, `POST /passcodes/csv`, `GET /rangers/trails` (dashboard; `?time=past\|future`, `?csv=true`), `GET /rangers/trails/:id`, `DELETE /rangers/trails/:id` (close a trail) |
| Ordering | `POST /permits` (reserve, optionally with a `passCode`), `POST /permits/add-hiker`, `GET /trails/:id/permits`, `GET /trails/:id/permits/csv`, `GET /trails/:id/revenue` (`?netrevenue=true`), `GET /notifications` |

## Running it

Requires Docker Desktop, and Node 18+ for the tests.

```powershell
npm install            # once: installs the workspaces (needed for the tests and the stress kit)
npm run up             # build and start everything: docker compose up --build -d
npm run ps             # wait until identity, catalog and ordering are "healthy"
npm run logs           # follow the services' logs
npm run down           # stop;  npm run reset  also deletes the data
```

| What | Where |
|---|---|
| Public API | http://localhost:4000/api/v1/... |
| Health of every service | http://localhost:4000/health |
| RabbitMQ management UI (queues, messages, dead letters) | http://localhost:15672 (trailhead / trailhead) |
| Mailpit, the inbox for every email the services send | http://localhost:8025 |
| MongoDB (one server, one database per service) | `mongodb://localhost:27018/?directConnection=true` |

Signing up works end to end: the confirmation link arrives in Mailpit. Trail images and OAuth logins need
real Cloudinary / Google / Facebook credentials (set them as environment variables before `npm run up`);
everything else works without them.

The JWT secret defaults to `local-dev-secret-change-me`. That's only for local development: set
`JWT_SECRET` for anything else.

## How the services talk

```
common/messaging/
  topology.js    every message type, every queue and its bindings
  broker.js      RabbitMQ: publish with confirms, consume, retry + dead-letter queues, reconnect
  outbox.js      transactional outbox + change-stream relay
  idempotent.js  idempotent consumers
```

- **Events vs commands.** Facts ("a user registered", "a trail closed") go to the topic exchange
  `trailhead.events`, where any service may subscribe. Saga commands and replies ("reserve a pass code
  use") go to the direct exchange `trailhead.commands`, and each has exactly one receiver.
- **The whole topology is declared by every service on connect.** RabbitMQ drops messages that no queue is
  bound to. If Ordering's queue only appeared when Ordering first started, everything published before
  then would be lost. Now the queue exists, and collects messages, whichever service starts first.
- **Transactional outbox.** A change and the message announcing it are written in **one MongoDB
  transaction** (`outbox` collection). A relay watches that collection with a **change stream**, publishes
  each message as soon as it is committed and marks it sent (a catch-up pass picks up anything written while
  the stream or RabbitMQ was down). If RabbitMQ is down, writes still succeed and the messages go out when it's back; if the transaction rolls back, nothing
  is published. Delivery is therefore *at least once*.
- **Idempotent consumers.** Because a message can arrive twice, every handler records the message id in
  `processed_messages`, in the same transaction as its own changes, and skips anything it has already seen.
- **Retries and dead letters.** A failing handler is retried every 2 s, up to 5 attempts. After that the
  message is moved to the service's `.dlq` queue (visible in the RabbitMQ UI), without blocking the rest
  of the queue.
- **Out-of-order safety.** Copies carry a version, and an older update never overwrites a newer one. A
  closed trail is kept as a tombstone, so a late "updated" can't bring it back.

| Message | From → to | Meaning |
|---|---|---|
| `identity.user.registered` / `.updated` / `.deleted` | Identity → Catalog, Ordering | keep the user copies current |
| `catalog.trail.upserted`, `catalog.permittype.upserted` | Catalog → Ordering | keep the trail and inventory copies current |
| `catalog.trail.closed` | Catalog → Ordering | saga 2: cancel permits, notify hikers |
| `ordering.inventory.changed` | Ordering → Catalog | seat counts for display |
| `ordering.permit.confirmed` | Ordering → Ordering | the permit email with a QR code, sent outside the request |
| `ordering.permit.cancelled` | Ordering → (no consumer yet) | announced for future subscribers |
| `catalog.passcode.reserve` / `.release`, `ordering.saga.reply` | Ordering ⇄ Catalog | saga 1 commands and replies |

## Saga 1: a permit with a pass code (orchestration)

A pass code belongs to Catalog (which counts its uses) and seats belong to Ordering, so a permit with a
code spans both. Ordering **orchestrates** it (`ordering/saga/passCodePermitSaga.js`):

```mermaid
sequenceDiagram
    participant C as Hiker
    participant O as Ordering (orchestrator)
    participant MQ as RabbitMQ
    participant K as Catalog
    C->>O: POST /permits {passCode}
    Note over O: One transaction: reserve seats,<br/>permits PENDING, saga PENDING,<br/>outbox: catalog.passcode.reserve
    O->>MQ: catalog.passcode.reserve
    MQ->>K: reserve
    Note over K: One transaction: take a use if<br/>uses < limits, record by sagaId,<br/>outbox: reply
    K->>MQ: ordering.saga.reply RESERVED / REJECTED
    MQ->>O: reply
    alt RESERVED
        Note over O: apply discount, permits CONFIRMED
        O-->>C: 200 {totalPrice}
    else REJECTED
        Note over O: compensate: release seats
        O-->>C: 404 invalid code / 400 limit reached
    else no reply within 5 s (Catalog down)
        Note over O: compensate: release seats,<br/>send catalog.passcode.release
        O-->>C: 503
    end
```

What makes it safe:

| Situation | Handling |
|---|---|
| 20 hikers race for a code with 5 uses left | Catalog's update only matches while `uses < limits`: exactly 5 win, the other 15 are compensated |
| Catalog is down | Ordering times out after 5 s, releases the seats and sends a release command; once Catalog is back, it reserves then releases, so no use is leaked |
| The release arrives **before** the reserve | Catalog stores a tombstone for the saga, so the late reserve is refused |
| A reply races the timeout | Every saga transition is a conditional update from `PENDING`, so exactly one of "confirm" and "compensate" happens. A reply for an already-compensated saga gives the use back |
| Ordering restarts mid-saga | The saga is stored in the database; a watchdog compensates any saga left `PENDING` past its deadline |
| The trail closes mid-saga | Its permits are cancelled; the late "reserved" reply finds nothing to confirm and releases the use |

The HTTP request waits for the outcome, so clients get a synchronous answer.

[PAYMENT_SAGA.md](PAYMENT_SAGA.md) is a design exercise that extends this saga with a payment service.

## Saga 2: closing a trail (choreography)

No orchestrator: each service reacts to the previous one's event.

```mermaid
sequenceDiagram
    participant R as Ranger
    participant K as Catalog
    participant MQ as RabbitMQ
    participant O as Ordering
    R->>K: DELETE /rangers/trails/:id
    Note over K: One transaction: delete trail,<br/>permit types, pass codes,<br/>outbox: catalog.trail.closed
    K-->>R: 200 (right away)
    K->>MQ: catalog.trail.closed
    MQ->>O: trail closed
    Note over O: One transaction: tombstone the trail,<br/>cancel permits, notify hikers,<br/>remove inventory,<br/>outbox: ordering.permit.cancelled
```

If Ordering is down, the message waits in its queue and the cascade completes when it returns. A test
covers exactly this.

## Tests

`e2e/` holds black-box tests through the gateway (Jest). Run them against a running stack:

```powershell
npm run up
npm run test:e2e        # ~1.5 minutes: some tests stop and start containers
npm run lint
```

| Suite | What it proves |
|---|---|
| `contract.test.js` (12) | The public API's status codes and messages across all three services, including a password change invalidating a token in every service |
| `passCodeSaga.test.js` (4) | Discount applied and use counted; unknown code compensated; 20 concurrent hikers on a 5-use code → exactly 5 permits and 5 uses; Catalog stopped → 503 within 10 s, seat released, use not leaked after restart |
| `failures.test.js` (6) | Last-permit race (1 of 50 wins); a request for several permit types with one sold out reserves nothing; a duplicated message applied once; a poison message retried, dead-lettered and not blocking the queue; Ordering stopped during a trail closure catches up; RabbitMQ stopped: permits still succeed and their events are delivered after it returns |

The tests read confirmation links from Mailpit, the way a user would. They only touch RabbitMQ and MongoDB
directly to inject duplicate or broken messages and to check exact seat counts.

## Performance and isolation

`stress/` is a load-testing kit: a bulk seeder (500 users, ~5,000 trails, ~11,000 permit types, ~100,000
permits) and [k6](https://k6.io) scenarios for browsing, logins, ranger dashboards, the last-permit race and
a 1-hour soak test. See [stress/README.md](stress/README.md).

The architecture was measured against a single-process build of the same API, on the same laptop, inside
Docker, against the same MongoDB container and data, at **10 concurrent requests**. The numbers compare
the two designs; they aren't absolute capacity.

| Endpoint | Single process p50 / p95 | Microservices p50 / p95 | Why |
|---|---|---|---|
| `GET /trails` (list, category, dates) | 119–139 / 172–232 ms | 153–176 / 209–325 ms | one extra network hop through the gateway |
| `GET /trails/:id` | 43 / 61 ms | 63 / 91 ms | same: the hop is a fixed ~20 ms here |
| `GET /trails?free=true` | 4.8 / 5.7 s | 6.2 / 7.3 s | missing index, same in both (see stress/README.md experiment 1) |
| `GET /rangers/trails` | 365 / 491 ms | 489 / 686 ms | API composition: Catalog waits for Ordering's revenue |
| `GET /trails/:id/revenue` | 332 / 551 ms | 263 / 350 ms | both scan all permits (no index); the query shape differs slightly, so treat this as noise |
| `POST /login` | 3.8 / 4.7 s | 3.7 / 4.7 s | bcrypt-bound either way |
| Last-permit race (50 hikers) | 1 winner | 1 winner | |

The difference that matters most is **isolation**. While 5 clients log in continuously:

| | Single process | Microservices |
|---|---|---|
| `GET /trails/:id` p50, alone → during logins | 12 ms → **1,132 ms** | 18 ms → **18 ms** |
| Logins completed per second meanwhile | 2.4 | **6.8** |

In a single process, password hashing blocks the one Node thread that also serves browsing. Split up,
Identity absorbs the login load, and Catalog doesn't notice it.

## Trade-offs and known limitations

What the split costs, and is worth knowing for a design discussion:

- **Eventual consistency.** A new user, trail or permit type reaches the other services a few milliseconds
  later. Catalog's "sold out" display can briefly lag; Ordering always makes the real check.
- **More moving parts.** Three databases, a broker, a gateway and a mail catcher instead of one process.
  Every failure mode in `failures.test.js` is a problem a single process simply doesn't have.
- **Duplicated data.** User, trail and permit-type copies trade storage and update traffic for
  independence and isolation.
- **Extra latency** of about 20 ms per request for the gateway hop, plus the API composition call on the
  ranger dashboard.

Simplifications made on purpose:

- **No CQRS read model.** The dashboard's revenue uses a synchronous call with a fallback (`totalprice:
  null` when Ordering is down) instead of a read model built from events.
- **Shared JWT secret (HS256).** Asymmetric keys (RS256 with a published public key) would stop the other
  services from being able to *sign* tokens.
- **One MongoDB server** hosts all three databases. Ownership is enforced by code and convention, not by
  separate servers or credentials.
- **The saga's HTTP request stays open** until the outcome is known (up to 5 s). A change stream on the
  sagas wakes it, so it doesn't poll, but a `202 Accepted` the client checks back on would scale further.
- **Emails are at least once.** A crash right after sending can send a confirmation twice.

## Where things are

```
docker-compose.yml   MongoDB (replica set), RabbitMQ, Mailpit, the services, the gateway
Dockerfile           one image definition for every service
common/              shared library: messaging, outbox, auth, errors, utilities
gateway/             routing table and proxy
identity/            userWriter.js: every user change + its event
catalog/             catalogEvents.js (what Catalog publishes), orderingClient.js (API composition),
                     handlers/passCodeHandlers.js (Catalog's side of saga 1)
ordering/            inventory.js (the only place seats change), saga/ (saga 1),
                     handlers/catalogHandlers.js (saga 2 and the copies), handlers/emailHandler.js
e2e/                 black-box tests, including failure scenarios
stress/              bulk seeder and k6 load scenarios
```
