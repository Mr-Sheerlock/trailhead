/**
 * Contract tests: the public API (routes, status codes and messages) as clients see it through the gateway.
 */
const h = require('./helpers');

let ranger;
let other;

beforeAll(async () => {
  [ranger, other] = await Promise.all([
    h.createUser('Ranger'),
    h.createUser('Other'),
  ]);
  await h.waitForUserCopy(ranger.token);
  await h.waitForUserCopy(other.token);
});

describe('gateway', () => {
  test('unknown routes are 404, not 401', async () => {
    const res = await h.api('GET', '/does-not-exist');
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch("Can't find /api/v1/does-not-exist");
  });
});

describe('identity', () => {
  test('signup needs a name, email and password', async () => {
    const res = await h.api('POST', '/signup', {
      body: { email: 'x@e2e.test', password: 'password123' },
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Please Enter password and email and name!');
  });

  test('login without credentials or with a wrong password is 401', async () => {
    const empty = await h.api('POST', '/login', { body: {} });
    expect(empty.status).toBe(401);
    expect(empty.body.message).toBe('Please provide email and password!');

    const wrong = await h.api('POST', '/login', {
      body: { email: ranger.email, password: 'not-the-password' },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.body.message).toBe('Incorrect email or password!');
  });

  test('update password checks the current password and the confirmation', async () => {
    const wrongCurrent = await h.api('PATCH', '/updatepassword', {
      token: other.token,
      body: {
        passwordCurrent: 'nope',
        password: 'newpassword1',
        confirmPassword: 'newpassword1',
      },
    });
    expect(wrongCurrent.status).toBe(401);
    expect(wrongCurrent.body.message).toBe('Your current password is wrong.');

    const mismatch = await h.api('PATCH', '/updatepassword', {
      token: other.token,
      body: {
        passwordCurrent: other.password,
        password: 'newpassword1',
        confirmPassword: 'different1',
      },
    });
    expect(mismatch.status).toBe(401);
    expect(mismatch.body.message).toBe('confirm password doesnt match');
  });

  test('a token is rejected by every service after the password changes', async () => {
    const user = await h.createUser('Changer');
    await h.waitForUserCopy(user.token);
    const changed = await h.api('PATCH', '/updatepassword', {
      token: user.token,
      body: {
        passwordCurrent: user.password,
        password: 'newpassword1',
        confirmPassword: 'newpassword1',
      },
    });
    expect(changed.status).toBe(200);

    // Catalog and Ordering learn about the change from Identity's event
    await h.waitFor(
      async () =>
        (
          await h.api('GET', '/rangers/trails', { token: user.token })
        ).status === 401
    );
    const ordering = await h.api('GET', '/notifications', {
      token: user.token,
    });
    expect(ordering.status).toBe(401);
    expect(ordering.body.message).toBe(
      'User recently changed password! Please log in again.'
    );
  });
});

describe('catalog', () => {
  test('creating a trail with an unsupported category is a 400 with the validation message', async () => {
    const res = await h.api('POST', '/trails', {
      token: ranger.token,
      body: {
        name: 'Bad category',
        startDate: new Date(Date.now() + h.DAY_MS).toISOString(),
        endDate: new Date(Date.now() + 2 * h.DAY_MS).toISOString(),
        category: 'food',
        locationName: 'Yosemite Valley',
      },
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(
      'Trail validation failed: category: food is not supported in trail categories'
    );
  });

  test('unknown trail is 404', async () => {
    const res = await h.api('GET', '/trails/64235403b361ed50a4419f60');
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('No such trail found with id');
  });

  test("other users can't edit or view a trail as its ranger", async () => {
    const { trailId } = await h.createTrailWithPermitType(ranger);
    const edit = await h.api('PATCH', `/trails/${trailId}`, {
      token: other.token,
      body: { description: 'hijack' },
    });
    expect(edit.status).toBe(404);
    expect(edit.body.message).toMatch(
      'You cannot edit trails that are not yours'
    );

    const view = await h.api('GET', `/rangers/trails/${trailId}`, {
      token: other.token,
    });
    expect(view.status).toBe(404);
    expect(view.body.message).toMatch(
      'You cannot access trails that are not yours'
    );
  });

  test('a password-protected private trail needs its password', async () => {
    const created = await h.api('POST', '/trails', {
      token: ranger.token,
      body: {
        name: 'Private party',
        startDate: new Date(Date.now() + h.DAY_MS).toISOString(),
        endDate: new Date(Date.now() + 2 * h.DAY_MS).toISOString(),
        category: 'Day hike',
        locationName: 'Yosemite Valley',
        privacy: true,
        password: 'secretpass',
      },
    });
    const trailId = created.body.data.trail._id;

    const withoutPassword = await h.api('GET', `/trails/${trailId}`);
    expect(withoutPassword.status).toBe(401);
    expect(withoutPassword.body.message).toBe(
      'You must enter the trail password'
    );

    const wrong = await h.api('POST', `/trails/${trailId}`, {
      body: { password: 'wrongpass' },
    });
    expect(wrong.status).toBe(404);
    expect(wrong.body.message).toBe('Invalid password');

    const right = await h.api('POST', `/trails/${trailId}`, {
      body: { password: 'secretpass' },
    });
    expect(right.status).toBe(200);
  });
});

describe('ordering', () => {
  test('a permit with invalid hiker data is a 400 and holds no seats', async () => {
    const { trailId, permitTypeId } = await h.createTrailWithPermitType(ranger);
    await h.waitFor(
      async () =>
        (
          await h.api('GET', `/trails/${trailId}/revenue`, {
            token: ranger.token,
          })
        ).status === 200
    );
    // Ordering learns about the permit type from a separate message, so it may answer 404
    // ("not available") for a moment. The request fails validation, so retrying holds no seats.
    let res;
    await h.waitFor(async () => {
      res = await h.api('POST', '/permits', {
        token: other.token,
        body: {
          trailID: trailId,
          name: { firstName: 'Guest', lastName: 'Buyer' },
          guestEmail: other.email,
          phoneNumber: '01012345678',
          gender: 'lol',
          permits: [{ permitTypeID: permitTypeId, quantity: 1 }],
        },
      });
      return res.status !== 404;
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch('lol is not supported as a gender');
  });

  test("only a trail's ranger can see its permits", async () => {
    const { trailId } = await h.createTrailWithPermitType(ranger);
    await h.waitFor(
      async () =>
        (
          await h.api('GET', `/trails/${trailId}/permits`, {
            token: ranger.token,
          })
        ).status === 200
    );
    const res = await h.api('GET', `/trails/${trailId}/permits`, {
      token: other.token,
    });
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(
      'You cannot access trails that are not yours'
    );
  });

  test('no notifications is a 404', async () => {
    const res = await h.api('GET', '/notifications', { token: other.token });
    expect(res.status).toBe(404);
    expect(res.body.message).toBe('No notifications currently');
  });
});
