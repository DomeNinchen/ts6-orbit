import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { authRoutes } from './auth.routes.js';
import { withBotRoutes } from './bot-routes.test-helpers.js';

test('changing the password: an account that only signs in through single sign-on is told that it has none', async () => {
  await withBotRoutes(async ({ prisma, send }) => {
    const real = globalThis.fetch;
    // User 2 of the test database has no password, like an account that single sign-on created.
    const token = jwt.sign({ id: 2, username: 'testbotop', role: 'bot-operator' }, config.jwtSecret, { algorithm: 'HS256' });
    globalThis.fetch = (url, init) => real(url, { ...init, headers: { ...init?.headers, authorization: `Bearer ${token}` } });
    try {
      const change = () => send('PUT', '/password', { currentPassword: 'whatever', newPassword: 'Longer-than-8-chars' });
      const { status, body } = await change();
      assert.equal(status, 400);
      assert.match(body.error, /single sign-on and has no password/);
      assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: 2 } })).passwordHash, null);
    } finally {
      globalThis.fetch = real;
    }
  }, undefined, { path: 'auth', router: authRoutes });
});
