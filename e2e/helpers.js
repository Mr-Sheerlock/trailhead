/**
 * Helpers for black-box tests of the whole system. Everything goes through the public gateway, the way a
 * client would; Mailpit (the local inbox) is read for confirmation links. The only "back doors" are the
 * RabbitMQ and MongoDB connections used by the failure tests to inspect or inject messages.
 */
const { execSync } = require('child_process');
const path = require('path');

const BASE_URL = process.env.BASE_URL || 'http://localhost:4000';
const API = `${BASE_URL}/api/v1`;
const MAILPIT_URL = process.env.MAILPIT_URL || 'http://localhost:8025';
const RABBITMQ_API =
  process.env.RABBITMQ_API || 'http://trailhead:trailhead@localhost:15672/api';
const COMPOSE_DIR = path.join(__dirname, '..');
const DAY_MS = 24 * 60 * 60 * 1000;

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Polls `check` until it returns a truthy value or the timeout passes. */
const waitFor = async (check, { timeoutMs = 15000, intervalMs = 200 } = {}) => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const result = await check();
    if (result) return result;
    if (Date.now() > deadline) throw new Error('waitFor: timed out');
    // eslint-disable-next-line no-await-in-loop
    await sleep(intervalMs);
  }
};

/**
 * Calls the public API. Returns { status, body }.
 * @param {string} method
 * @param {string} url - Path under /api/v1, e.g. "/trails".
 * @param {{ token?: string, body?: object }} [options]
 */
const api = async (method, url, { token, body } = {}) => {
  const response = await fetch(`${API}${url}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    // not JSON (e.g. CSV)
  }
  return { status: response.status, body: parsed, headers: response.headers };
};

/** Finds the newest email sent to `email` in Mailpit and returns its first link. */
const getLinkFromEmail = (email) =>
  waitFor(async () => {
    const search = await fetch(
      `${MAILPIT_URL}/api/v1/search?query=${encodeURIComponent(`to:${email}`)}`
    ).then((r) => r.json());
    if (!search.messages || search.messages.length === 0) return null;
    const message = await fetch(
      `${MAILPIT_URL}/api/v1/message/${search.messages[0].ID}`
    ).then((r) => r.json());
    const match = message.Text.match(/https?:\/\/\S+/);
    return match && match[0];
  });

let userCounter = 0;
/**
 * Signs up a new user, confirms the email via the link Mailpit received, and logs in.
 * @returns {Promise<{ email: string, password: string, token: string, id: string }>}
 */
const createUser = async (firstName = 'Test') => {
  userCounter += 1;
  const email = `user${Date.now()}${userCounter}@e2e.test`;
  const password = 'password123';
  const signup = await api('POST', '/signup', {
    body: {
      name: { firstName, lastName: 'Tester' },
      email,
      password,
      confirmPassword: password,
    },
  });
  if (signup.status !== 200) {
    throw new Error(`signup failed: ${JSON.stringify(signup.body)}`);
  }
  const link = await getLinkFromEmail(email);
  await fetch(link, { redirect: 'manual' });
  const login = await api('POST', '/login', { body: { email, password } });
  if (login.status !== 200) {
    throw new Error(`login failed: ${JSON.stringify(login.body)}`);
  }
  return {
    email,
    password,
    token: login.body.token,
    id: login.body.data.user._id,
  };
};

/**
 * Waits until a service knows a newly created user (its users copy is filled from Identity's events,
 * which takes a moment: eventual consistency).
 */
const waitForUserCopy = (token, probeUrl = '/rangers/trails') =>
  waitFor(async () => (await api('GET', probeUrl, { token })).status === 200);

/** Creates a published trail with one permit type, as `ranger`. */
const createTrailWithPermitType = async (
  ranger,
  { capacity = 10, price = 100, trailName = 'E2E Trail' } = {}
) => {
  const created = await api('POST', '/trails', {
    token: ranger.token,
    body: {
      name: trailName,
      startDate: new Date(Date.now() + DAY_MS).toISOString(),
      endDate: new Date(Date.now() + 3 * DAY_MS).toISOString(),
      category: 'Day hike',
      locationName: 'Yosemite Valley',
      location: '-119.5383,37.7456',
    },
  });
  if (created.status !== 200) {
    throw new Error(`create trail failed: ${JSON.stringify(created.body)}`);
  }
  const trailId = created.body.data.trail._id;

  const permitType = await api('POST', '/permit-types', {
    token: ranger.token,
    body: {
      trailID: trailId,
      name: 'Day use',
      type: 'Day use',
      price,
      capacity,
      sellingStartTime: new Date(Date.now() + 60 * 1000).toISOString(),
      sellingEndTime: new Date(Date.now() + 2 * DAY_MS).toISOString(),
    },
  });
  if (permitType.status !== 200) {
    throw new Error(`create permit failed: ${JSON.stringify(permitType.body)}`);
  }
  const permitTypes = await api(
    'GET',
    `/rangers/trails/${trailId}/permit-types`,
    {
      token: ranger.token,
    }
  );
  const publish = await api('PATCH', `/trails/${trailId}`, {
    token: ranger.token,
    body: { draft: false },
  });
  if (publish.status !== 200) {
    throw new Error(`publish failed: ${JSON.stringify(publish.body)}`);
  }
  return { trailId, permitTypeId: permitTypes.body.data.permitTypes[0]._id };
};

/** Number of messages waiting in a RabbitMQ queue (management API). */
const queueDepth = async (queue) => {
  const url = new URL(`${RABBITMQ_API}/queues/%2F/${queue}`);
  const { username, password } = url;
  url.username = '';
  url.password = '';
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString(
        'base64'
      )}`,
    },
  });
  const body = await response.json();
  return body.messages;
};

/** Runs `docker compose <args>` in the services folder. */
const compose = (args) =>
  execSync(`docker compose ${args}`, { cwd: COMPOSE_DIR, stdio: 'pipe' });

/** Waits until the gateway reports a service healthy. */
const waitForHealthy = (service, timeoutMs = 60000) =>
  waitFor(
    async () => {
      try {
        const health = await fetch(`${BASE_URL}/health`).then((r) => r.json());
        return health.services[service] && health.services[service].ok;
      } catch (err) {
        return false;
      }
    },
    { timeoutMs, intervalMs: 1000 }
  );

module.exports = {
  API,
  DAY_MS,
  sleep,
  waitFor,
  api,
  createUser,
  waitForUserCopy,
  createTrailWithPermitType,
  getLinkFromEmail,
  queueDepth,
  compose,
  waitForHealthy,
};
