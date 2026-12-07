# Design exercise: a pass-code permit with a Payment service

> **Status: design only, not implemented.** It extends Saga 1 in [README.md](README.md) with a
> hypothetical **Payment** service in front of a payment provider (PSP, e.g. Stripe). The names of new
> messages, states and endpoints are proposals that follow the existing conventions.

Contents:

1. [How to approach a saga design](#1-how-to-approach-a-saga-design)
2. [Invariants and ownership](#2-invariants-and-ownership)
3. [Ordering the steps](#3-ordering-the-steps-compensatable-pivot-retriable)
4. [The happy path](#4-the-happy-path)
5. [When the bank asks for 3-D Secure](#5-when-the-bank-asks-for-3-d-secure)
6. [The saga state machine](#6-the-saga-state-machine)
7. [Failure paths](#7-failure-paths)
8. [Step contracts](#8-step-contracts)
9. [Inside the Payment service](#9-inside-the-payment-service-calling-something-you-cant-roll-back)
10. [Retries](#10-retries-which-errors-to-retry-and-how)
11. [Races, and the "single arbiter" rule](#11-races-and-the-single-arbiter-rule)
12. [Isolation: what others see mid-saga](#12-isolation-what-others-see-mid-saga)
13. [Corner cases](#13-corner-cases)
14. [The HTTP API](#14-the-http-api)
15. [Safety nets](#15-safety-nets-reconciliation-observability-humans)
16. [Testing it](#16-testing-it)
17. [Checklist: things people miss](#17-checklist-things-people-miss)

---

## 1. How to approach a saga design

Don't start from the diagram. Start from what must never go wrong, then work through how each step can
fail. The diagram comes out of that. A method that works:

1. **Write the invariants in business words.** Things like "never charge a customer without giving them
   permits". These are what you will check every decision against.
2. **Map ownership.** Which service decides each invariant? A rule enforced inside one service is cheap;
   a rule spread across services needs a saga step.
3. **List the steps and classify each one:** compensatable (can be undone), pivot (the point of no
   return), or retriable (after the pivot: must eventually succeed). Order them so failures happen early
   and cheaply, and the irreversible step comes as late as possible.
4. **Write a contract per step:** command, idempotency key, success reply, failure replies, compensation,
   deadline.
5. **Draw the state machine.** Every transition is one conditional update ("only if the status is still
   X") plus its outbox messages, in one transaction.
6. **Run the failure matrix on every step.** For each step ask what happens if it:

   | fails | times out (outcome unknown) | is delivered twice | is delayed for minutes | arrives out of order | arrives after we compensated |
   |---|---|---|---|---|---|

   Then ask: what if *my* service crashes just before or after sending? What if *their* service crashes
   just before or after acting?
7. **Find the races** and name, for each one, the single place where the outcome is decided atomically.
8. **Check isolation:** who can see the in-between states, and what do they do with them?
9. **Decide what the user sees:** wait, 202 and poll, or a redirect.
10. **Add the safety nets:** deadlines, a watchdog, dead letters, reconciliation, a human queue, metrics.
11. **Write the failure tests first.** Each corner case in section 13 should become a test.

The rest of this document applies that method.

## 2. Invariants and ownership

| # | Invariant | Who can enforce it |
|---|---|---|
| I1 | Never sell more seats than capacity | Ordering (seat inventory), atomically, as today |
| I2 | Never exceed a pass code's usage limit | Catalog (pass codes), atomically, as today |
| I3 | **Never charge a customer without confirmed permits** | nobody alone: Ordering + Payment |
| I4 | **Never confirm permits without the money** (unless the total is 0) | nobody alone: Ordering + Payment |
| I5 | The amount charged equals the amount recorded on the permits, to the cent | Ordering computes it, Payment charges exactly that |
| I6 | A customer is never charged twice for one checkout | Payment, using idempotency keys at the PSP |

I3 and I4 pull in opposite directions, and between them they decide the order of the steps.

## 3. Ordering the steps: compensatable, pivot, retriable

| Order | Step | Kind | Why it's here |
|---|---|---|---|
| 1 | **Hold seats** (Ordering, local) | compensatable | Local, cheap, and the most contended resource. Fail fast with "sold out" before talking to anyone. |
| 2 | **Reserve the pass code** (Catalog) | compensatable | The discount determines the amount, so it must come before payment. |
| 3 | **Authorize payment** (Payment → PSP) | compensatable | Places a *hold* on the card. Cancelling (voiding) a hold is free and invisible to the customer. |
| 4 | **Capture payment** | **pivot** | Money moves. After this, the saga only goes **forward**. |
| 5 | **Confirm permits** (Ordering, local) | retriable | Can't fail: the seats are already held. |
| 6 | Send emails, update counts | retriable | Side effects of `ordering.permit.confirmed`, as today. |

- **Before the pivot**, a failure means *backward recovery*: undo what was done.
- **After the pivot**, a failure means *forward recovery*: retry until it succeeds. There is nothing
  automatic to undo any more; undoing a capture is a **refund**, which is a separate business process.

### Why authorize-then-capture instead of charging in one go

Most PSPs support "authorize now, capture later" (Stripe: `capture_method: manual`).

| | One-step charge | Authorize + capture |
|---|---|---|
| Undo before the permit is confirmed | **refund**: fees may not come back, slow, the customer sees a charge then a refund | **void**: free, instant, the customer only ever sees a pending hold |
| Steps | 1 | 2 |
| Arbiter for "cancel vs succeed" races | weaker: money has already moved | **strong**: until *we* send capture, a cancel always works (section 11) |

### Alternative orders, and why they're worse

- **Payment first:** if the seats then turn out to be sold out, you refund. That breaks I3, if only for a
  moment.
- **Pass code after payment:** the amount isn't known when you authorize.
- **Confirm permits before capture:** if the capture then fails, you've broken I4.
- **Choreography instead of orchestration:** with 4 participants and branches (3-D Secure, zero total),
  the flow would be scattered across services' event handlers. With orchestration the whole state lives
  in one place, Ordering's `sagas` collection, which you can query and repair.

## 4. The happy path

Every arrow between services goes through the outbox and RabbitMQ, as in the existing Saga 1. The broker is
omitted to keep the diagram readable.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant O as Ordering (orchestrator)
    participant K as Catalog
    participant P as Payment
    participant S as PSP (e.g. Stripe)
    C->>O: POST /permits {permits, passCode, paymentMethodId}<br/>Idempotency-Key: k1
    Note over O: Tx 1: saga SEATS_HELD (unique on k1),<br/>reserve seats, permits PENDING,<br/>outbox: catalog.passcode.reserve
    O->>K: catalog.passcode.reserve {sagaId, code}
    Note over K: Tx: take a use if uses < limits,<br/>record by sagaId, outbox: reply
    K-->>O: PassCodeReserved {discount}
    Note over O: Tx 2: total in integer cents,<br/>saga AUTHORIZING, outbox: payment.authorize
    O->>P: payment.authorize {sagaId, amount, currency, paymentMethodId}
    Note over P: Tx: payment row AUTHORIZING (unique on sagaId)
    P->>S: create PaymentIntent (manual capture), store its id,<br/>then confirm it. Idempotency-Key: sagaId:authorize
    S-->>P: requires_capture (hold placed)
    P-->>O: PaymentAuthorized {paymentId}
    Note over O: Tx 3: saga CAPTURING (PIVOT), outbox: payment.capture
    O->>P: payment.capture {sagaId}
    P->>S: capture. Idempotency-Key: sagaId:capture
    S-->>P: succeeded
    P-->>O: PaymentCaptured
    Note over O: Tx 4: permits CONFIRMED, saga COMPLETED,<br/>outbox: ordering.permit.confirmed
    O-->>C: 200 {totalPrice}
```

The HTTP request waits for the outcome, as Saga 1 does today. If the saga isn't finished within a few
seconds, the client gets a 202 instead (section 14).

## 5. When the bank asks for 3-D Secure

In Europe and elsewhere, strong customer authentication rules (PSD2/SCA) mean the bank can demand that the
customer confirms in their banking app or with a code. This **cannot finish inside one HTTP request**: the
customer has to act in the browser. Designs that assume "payment answers in a second" break here.

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant O as Ordering
    participant P as Payment
    participant S as PSP
    O->>P: payment.authorize
    P->>S: confirm PaymentIntent
    S-->>P: requires_action + client secret
    P-->>O: PaymentRequiresAction {clientSecret}
    Note over O: saga AWAITING_CUSTOMER,<br/>seats and pass code stay held until holdExpiresAt
    O-->>C: 202 {sagaId, status: requires_action, clientSecret}
    C->>S: customer completes the challenge (PSP's browser SDK)
    S->>P: signed webhook, e.g. payment_intent.amount_capturable_updated
    Note over P: verify the signature, dedupe by event id,<br/>re-fetch the PaymentIntent (don't trust event order)
    P-->>O: PaymentAuthorized
    Note over O: saga CAPTURING (pivot), then as in section 4
    C->>O: GET /permits/checkouts/:sagaId (polling)
    O-->>C: 200 {status: COMPLETED, totalPrice}
```

Never confirm anything because the **client** says "payment succeeded" (e.g. a redirect URL). Only the
PSP's state, read server-to-server, counts.

## 6. The saga state machine

```mermaid
stateDiagram-v2
    [*] --> SEATS_HELD: POST /permits, tx 1
    SEATS_HELD --> AUTHORIZING: PassCodeReserved, total above 0
    SEATS_HELD --> COMPLETED: PassCodeReserved, total is 0
    SEATS_HELD --> COMPENSATING: PassCodeRejected, or deadline
    AUTHORIZING --> CAPTURING: Authorized, the pivot
    AUTHORIZING --> AWAITING_CUSTOMER: RequiresAction
    AUTHORIZING --> COMPENSATING: Declined
    AUTHORIZING --> RESOLVING: deadline
    AWAITING_CUSTOMER --> CAPTURING: Authorized, the pivot
    AWAITING_CUSTOMER --> RESOLVING: hold expired, or customer cancelled
    RESOLVING --> CAPTURING: PSP says authorized
    RESOLVING --> COMPENSATING: PSP says cancelled
    CAPTURING --> COMPLETED: Captured, permits confirmed
    CAPTURING --> NEEDS_ATTENTION: capture failed permanently
    COMPENSATING --> FAILED: pass code released, payment voided, seats released
    COMPLETED --> [*]
    FAILED --> [*]
```

Rules that make it safe:

- **Every transition is conditional on the current state:**
  `updateOne({ _id: sagaId, status: 'AUTHORIZING' }, { status: 'CAPTURING' })`. If two events race,
  exactly one transition happens, and the loser sees `matchedCount: 0`. This is how the current Saga 1
  already handles "reply vs timeout".
- **Each transition and the commands it sends commit together** (outbox).
- **`RESOLVING` exists because a timeout doesn't mean failure.** "No answer from Payment" may mean the card
  *was* authorized and the reply is slow. Instead of compensating blindly, ask the PSP to decide (section 11).
- **`COMPENSATING` sends every compensation that might be needed,** even for steps that may not have
  happened. Every compensation is idempotent and tolerates arriving *before* its action (tombstones, as
  Catalog's pass code release already does).
- **Late messages for a finished saga are compensated, not ignored:**
  - `PaymentAuthorized` arriving for a `FAILED` saga → send `payment.cancel` (void).
  - `PassCodeReserved` arriving for a `FAILED` saga → send `catalog.passcode.release`, as today.
- **`NEEDS_ATTENTION` is the human exit.** Every saga needs one: a state where software stops guessing and
  a person decides.

## 7. Failure paths

```mermaid
flowchart TD
    start([POST /permits]) --> seats{Hold seats<br/>local transaction}
    seats -- sold out --> r400[400 sold out<br/>nothing to undo]
    seats -- held --> passCode{Reserve pass code<br/>at Catalog}
    passCode -- rejected --> undoSeats[Release seats]
    passCode -- no reply by deadline --> undoPassCode[Send passcode.release<br/>and release seats]
    passCode -- reserved --> total[Compute the total<br/>in integer cents]
    total -- total is 0 --> confirm
    total -- total above 0 --> auth{Authorize payment}
    auth -- declined --> undoAll[Release pass code<br/>and release seats]
    auth -- needs 3-D Secure --> wait{Customer completes<br/>the challenge in time?}
    wait -- yes --> pivot
    wait -- no, hold expired --> resolve
    auth -- no reply by deadline --> resolve{Ask the PSP:<br/>authorized?}
    resolve -- yes --> pivot
    resolve -- no, so cancel it --> undoAll
    auth -- authorized --> pivot[[PIVOT: send capture<br/>from here on, only forward]]
    pivot --> capture{Capture}
    capture -- transient error --> capture
    capture -- permanent error --> human[NEEDS_ATTENTION<br/>alert and manual queue]
    capture -- captured --> confirm[Confirm permits<br/>publish permit.confirmed]
    confirm --> done([COMPLETED])
    undoSeats --> failed([FAILED])
    undoPassCode --> failed
    undoAll --> failed
```

## 8. Step contracts

| Step | Message (via outbox) | Idempotency | Success | Business failures | Compensation | Deadline |
|---|---|---|---|---|---|---|
| Hold seats | none (local) | client `Idempotency-Key` → unique `sagaId` | seats held | sold out → 400 | release seats (local, by sagaId) | hold TTL, e.g. 15 min |
| Reserve passCode | `catalog.passcode.reserve` | `sagaId` (exists today) | `PassCodeReserved {discount}` | `PassCodeRejected {not_found, limit_reached}` | `catalog.passcode.release` (tombstone if early) | 5 s |
| Authorize | `payment.authorize {amount, currency, paymentMethodId}` | `sagaId`; at the PSP: `sagaId:authorize` | `PaymentAuthorized` / `PaymentRequiresAction` | `PaymentDeclined {code}` | `payment.cancel` (void; tombstone if early) | 30 s; with 3-D Secure: the hold TTL |
| Resolve | `payment.resolve` | `sagaId` | `PaymentAuthorized` / `PaymentCancelled` | none | none | retried until answered |
| Capture (pivot) | `payment.capture` | `sagaId`; at the PSP: `sagaId:capture` | `PaymentCaptured` | none expected; permanent → `NEEDS_ATTENTION` | **none automatic** (refund = separate flow) | retry with backoff, alert after N minutes |
| Confirm | none (local) | `sagaId` | permits `CONFIRMED` | none | none | none |

## 9. Inside the Payment service: calling something you can't roll back

This is the hardest part, and the part most often done wrong. The call to the PSP is a **side effect
outside your database**: no MongoDB transaction can undo a charge. The outbox pattern can't cover it.

The naive handler, `processed_messages` + "call Stripe" in one transaction, fails in two ways:

- **Mark processed, then crash before calling the PSP** → the message is never redelivered, so the saga
  hangs until its deadline.
- **Call the PSP, then crash before marking processed** → redelivery calls the PSP again. You get a second
  charge, unless the PSP deduplicates it.

The pattern that works:

1. **Record the intent first**, in its own transaction: a `payments` row `{ _id: sagaId, status:
   'AUTHORIZING', amount }`, unique on `sagaId`. A duplicate command finds the row and resumes from its
   status instead of starting over.
2. **Create the PaymentIntent without confirming it, and store its id** on the row. Now you can always
   find it again, even after the PSP forgets your idempotency key. (Stripe keeps idempotency keys for about
   24 hours; a retry after that with only the key would create a **second** payment.)
3. **Confirm it by id**, with an idempotency key. Confirming an already-confirmed PaymentIntent is safe.
4. **Record the result and the reply** in one transaction: row status + outbox `PaymentAuthorized`.
5. **Make the handler resumable:** on any redelivery, look at the row's status and continue from there.
   Every PSP call is safe to repeat.

The general rule: **you can't make an external call atomic with your database, so make it repeatable
instead** (idempotency keys, plus a stored external id).

Webhooks need the same treatment:

- **Verify the signature.** The webhook endpoint is public, and anyone can POST to it.
- **Deduplicate by the PSP's event id.** PSPs deliver webhooks at least once and retry for days.
- **Treat a webhook as a hint, not as the truth.** Events arrive out of order. When one arrives, re-fetch the
  PaymentIntent and act on its *current* status.
- **Expect the webhook and the API response to race.** Both paths should call the same
  "apply PSP status" function, whose transitions are conditional.

## 10. Retries: which errors to retry, and how

| Kind of error | Example | Action |
|---|---|---|
| Transient | network reset, 503, MongoDB `WriteConflict` | retry with exponential backoff + jitter, **same idempotency key** |
| **Unknown outcome** | timeout *after* the request was sent | **never assume failure.** Retry with the same key, or ask for the status (`RESOLVING`) |
| Rate limited | PSP 429 | wait for `Retry-After`, then retry |
| Business rejection | card declined, pass code limit reached, sold out | **don't retry.** Compensate and tell the user |
| Poison message | malformed payload, a bug | dead-letter after N attempts. The saga's deadline then takes over. Alert |
| Permanent, after the pivot | capture rejected, authorization expired | can't compensate automatically → `NEEDS_ATTENTION` |

Two things people miss:

- **Retries multiply across layers.** If the client, the gateway, the broker, the Payment service and the
  PSP's SDK each retry 3 times, one failing call can become 3⁵ = 243 calls. That's a *retry storm* that
  keeps a struggling service down. Retry at one layer (here: the broker's retry queue plus the PSP SDK) and
  give the others short timeouts.
- **Retrying a declined card is not "resilience".** It can get the card blocked for suspected fraud.

## 11. Races, and the "single arbiter" rule

For every race, name **the one place where the outcome is decided atomically**. If you can't name it, the
race isn't handled.

| Race | Arbiter |
|---|---|
| Two checkouts for the last seat | Ordering's conditional `$inc` on the inventory (exists today) |
| Two checkouts for the last pass code use | Catalog's conditional `$inc` on `uses` (exists today) |
| Customer double-clicks "Pay" | unique index on the client's `Idempotency-Key` → the same `sagaId` comes back |
| A reply arrives just as the deadline fires | conditional saga transition: exactly one of "advance" and "compensate" wins |
| **The customer finishes 3-D Secure just as the hold expires** | **the PSP's PaymentIntent state**: "cancel" and "confirm" are atomic there. In `RESOLVING`, Payment re-fetches the intent: if authorized → go forward; otherwise cancel it. If the cancel loses to a last-second confirmation, re-fetch and go forward. |
| The trail is deleted while a checkout is running | route the deletion **through the saga**: `abort` is a conditional transition. Before the pivot, the abort wins and compensates. If `CAPTURING` already won, finish, then refund through the refund flow. |
| The webhook and the API response report the same result | conditional transitions on the `payments` row: the second one is a no-op |
| Two Ordering replicas run the watchdog | conditional transitions make double processing harmless (optionally, a lease so only one runs) |

Why manual capture helps here: until Ordering sends `payment.capture`, **no money has moved**, and a cancel
always succeeds. Capture is sent only on the conditional transition into `CAPTURING`, which can't happen
after `COMPENSATING`. So I3 holds whatever order the messages arrive in.

## 12. Isolation: what others see mid-saga

A saga has the A, C and D of ACID but **not the I**. Other requests can see its in-between states. Decide
deliberately what they see. (Chris Richardson calls these countermeasures *semantic lock*,
*pessimistic view* and *reread value*.)

| Who looks | What they could see | Countermeasure |
|---|---|---|
| Ranger's revenue dashboard | `PENDING` permits that may never be paid | count only `CONFIRMED` (semantic lock: the status *is* the lock) |
| Trail page: seats left | held seats count as taken, so the trail can look sold out | short holds, release on explicit cancel, show "N being purchased" |
| Pass code usage | uses held by abandoned checkouts, so the code looks used up | same as seats: short holds, released by the watchdog |
| The buyer's own permits list | a permit that isn't paid yet | show it as "processing", never as a valid permit |
| Price edits by the ranger | a checkout already running | the price is **locked into the saga at the start**; edits apply to new checkouts only |

Something people miss: **holds are a denial-of-service vector.** A script can hold every seat by starting
checkouts and abandoning them at 3-D Secure. Limit active holds per user, keep the TTL short, and rate-limit
checkout starts.

## 13. Corner cases

**Client and user behaviour**

| What happens | If you miss it | Handling |
|---|---|---|
| Double click / retried request | two sagas, charged twice | `Idempotency-Key` header, unique per user; a different body with the same key → 409 |
| Tab closed during 3-D Secure | seats and pass code held forever | hold TTL, then `RESOLVING`, which compensates |
| Back button, then "Pay" again | a second checkout for the same seats | new key = new saga; the old one expires and releases its holds |
| Client says "paid" via redirect | free permits for anyone who fakes the redirect | trust only server-to-server PSP state |

**Time**

| What happens | If you miss it | Handling |
|---|---|---|
| Timeout on authorize | compensating a card that *was* authorized: a hold with no permit | `RESOLVING`: ask the PSP, never assume |
| Hold expires while capture is retrying | seats released after the money was taken | hold expiry applies **only before the pivot** |
| Authorization expires (typically about 7 days for cards) | capture fails long after an outage | capture right after authorization; alert on old `CAPTURING` sagas |
| Sale window closes mid-checkout | sold after the deadline, or refused after payment | check at saga start; an in-flight saga completes |

**Messaging**

| What happens | If you miss it | Handling |
|---|---|---|
| Any command delivered twice | double reservation or double charge | idempotent by `sagaId`, plus PSP idempotency keys |
| Compensation arrives before its action | the late action succeeds and leaks | tombstones (like Catalog's pass code release today) |
| A command dead-lettered | saga stuck forever | per-state deadlines + watchdog; alert on DLQ depth |
| A late success after compensation | a hold on the card, or a used pass code, with no permit | compensate late successes (section 6) |

**Money**

| What happens | If you miss it | Handling |
|---|---|---|
| Floating-point prices | amount charged ≠ sum of permits, cents drift | **integer minor units** (cents) everywhere |
| Splitting a discount across several permits | rounding remainders lost | largest-remainder split so the parts add up exactly |
| A pass code makes the total 0 | sending a 0 amount to the PSP, which most reject | skip payment: `SEATS_HELD → COMPLETED` |
| Currency | charging 100 in the wrong currency | currency stored on the trail, locked into the saga, sent to Payment |
| PSP idempotency key expired before a retry | a second PaymentIntent, double charge | store the PaymentIntent id before confirming (section 9) |

**Infrastructure**

| What happens | If you miss it | Handling |
|---|---|---|
| Ordering crashes mid-saga | saga stuck | state is in the database; the watchdog resumes it (backward before the pivot, forward after) |
| Payment crashes after calling the PSP | double charge on restart | resumable handler + PSP idempotency (section 9) |
| PSP is down | every checkout hangs | short timeout → `RESOLVING` → compensate; maybe a circuit breaker so checkouts fail fast |
| Webhook endpoint down for hours | authorizations never noticed | PSP retries webhooks; `RESOLVING` polls; nightly reconciliation |
| Catalog down | permits with a pass code fail (503), as today | unchanged; permits without a pass code still work |

**Business**

| What happens | If you miss it | Handling |
|---|---|---|
| Trail deleted mid-checkout | charged for a cancelled trail | abort through the saga (section 11); after capture, refund |
| Ranger lowers capacity below the seats held | negative availability | reject capacity below `currentReservations` |
| Pass code deleted mid-checkout | the discount disappears after it was shown | the discount is locked when reserved; deletion affects new checkouts |
| Chargeback weeks later | permits stay valid for money that was taken back | a separate dispute flow consuming the PSP's dispute webhooks; out of this saga's scope |

## 14. The HTTP API

3-D Secure forces a change to today's "always answer synchronously" contract:

| Outcome | Response |
|---|---|
| Completed within a few seconds | `200 {totalPrice, permits}`, as today |
| Waiting for the customer | `202 {sagaId, status: "requires_action", clientSecret}` |
| Still running when the wait ends | `202 {sagaId, status: "processing"}` |
| Card declined | `402 Payment Required {reason}` |
| Sold out / pass code limit reached | `400`, as today |
| Invalid pass code | `404`, as today |
| Same `Idempotency-Key`, different body | `409 Conflict` |
| Catalog or the PSP unreachable, compensated | `503`, as today |

The client then polls `GET /api/v1/permits/checkouts/:sagaId`. Later you could push the status instead,
over a WebSocket or server-sent events.

## 15. Safety nets: reconciliation, observability, humans

Messaging bugs will happen; money systems plan for that.

- **Reconciliation job (nightly, plus hourly for recent sagas).** Compare the PSP's records with yours:

  | PSP says | Ordering says | Action |
  |---|---|---|
  | captured | `COMPLETED` | ✅ |
  | captured | anything else | alert; refund or confirm manually |
  | authorized, older than 1 hour | not `CAPTURING` / `COMPLETED` | void it |
  | nothing | `COMPLETED` with total above 0 | alert: permits given without payment |

- **The `sagaId` is the correlation id everywhere:** logs, messages, the `payments` row, and the PSP's
  `metadata`. One id lets you follow a checkout across every system, the PSP's dashboard included.
- **Metrics:**
  - sagas by final state;
  - time spent in each state;
  - compensation rate;
  - number of non-final sagas past their deadline ("stuck");
  - DLQ depth;
  - age of the oldest unsent outbox row.
- **The `NEEDS_ATTENTION` queue:** a small admin view listing these sagas with their full history, and
  actions such as "retry capture", "cancel and refund", "confirm manually".

## 16. Testing it

Use a **fake PSP**, like Mailpit is a fake mail server. It's a small HTTP service that behaves according to
the payment method sent, the way Stripe's test cards do:

| Payment method | Fake PSP behaviour |
|---|---|
| `pm_ok` | authorizes, captures |
| `pm_decline` | declines |
| `pm_3ds` | requires action; a test endpoint completes the challenge |
| `pm_slow` | answers after 40 s (longer than the deadline) |
| `pm_timeout_then_ok` | times out once, then succeeds with the same idempotency key |
| `pm_capture_fails` | authorizes, then rejects the capture |

It also needs to send webhooks with duplicates and out of order, on request. (`stripe-mock` exists, but it's
stateless and can't script these scenarios.)

Tests to write, one per corner case, in the style of `e2e/failures.test.js`:

1. Happy path, with and without a pass code, and a pass code that makes the total 0.
2. Decline → seats and pass code released, 402.
3. 3-D Secure completed → 202, then `COMPLETED`; abandoned → holds released after the TTL.
4. Authorize times out but succeeded → `RESOLVING` → completed. Exactly one charge at the fake PSP.
5. Payment service stopped mid-saga → compensated; after restart, no hold left at the PSP.
6. Duplicate `payment.authorize` and duplicate webhooks → one PaymentIntent, one charge.
7. Double submit with the same `Idempotency-Key` → same `sagaId`, one charge.
8. 3-D Secure completed at the same moment as the hold expiry → either completed, or cancelled with no
   charge, never charged without permits.
9. Trail deleted mid-checkout, before and after the pivot.
10. Capture fails permanently → `NEEDS_ATTENTION`, alert raised, seats still held.
11. Reconciliation finds a planted inconsistency.

After every test, assert the invariants from section 2 directly, not just the HTTP responses:

- seats booked ≤ capacity;
- pass code uses ≤ limit;
- PSP captured amount = sum of `CONFIRMED` permits;
- no hold left at the PSP without a running saga.

## 17. Checklist: things people miss

- [ ] A timeout means **"unknown"**, not "failed".
- [ ] An external call can't be part of your transaction: make it **idempotent and resumable** instead.
- [ ] Store the external id **before** the step that moves money.
- [ ] Exactly **one pivot**; backward recovery before it, forward recovery after it.
- [ ] Every compensation tolerates arriving **before** its action and arriving **twice**.
- [ ] Late successes after compensation are **compensated**, not ignored.
- [ ] Every race has a named **arbiter**.
- [ ] Money in **integer cents**; discounts split so the parts add up exactly.
- [ ] 3-D Secure means the API **can't always answer synchronously**.
- [ ] Never trust the client about payment results; verify webhooks; treat them as hints.
- [ ] Holds can be **abused**: TTLs, per-user limits.
- [ ] Reads during a saga see in-between states: count only `CONFIRMED`.
- [ ] Retry at one layer only; never retry business rejections.
- [ ] A **human exit** (`NEEDS_ATTENTION`) and a **reconciliation** job, because some failures are
      invisible to the code that caused them.
- [ ] Assert the **invariants** in tests, not just the status codes.

### Applying this to the current code

Running the money rows of section 13 against today's Saga 1 finds one real issue:
`applyDiscount` in [ordering/saga/replyHandler.js](ordering/saga/replyHandler.js) splits the discount with
floating-point multiplication (`permit.price *= discounted / total`). Prices can become values like
`33.333333…`, and the permits' prices may not add up exactly to `totalPrice`. Before adding payments, switch
to integer cents and a largest-remainder split.
