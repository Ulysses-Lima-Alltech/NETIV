import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, beforeEach, test } from 'node:test';
import express from 'express';
import { createIntegrationPool, integrationDatabaseUrl, resetAuthIntegrationData } from './helpers/authIntegrationDb.js';

const pool = createIntegrationPool();
const integrationTest = pool ? test : test.skip;
const temporary = 'temporary-test-value';

if (pool) {
  process.env.DATABASE_URL = integrationDatabaseUrl()!;
  beforeEach(() => resetAuthIntegrationData(pool));
  after(async () => {
    await pool.end();
    const { getPool } = await import('../db/pg.js');
    await getPool().end();
  });
}

integrationTest('somente ulysses e qmape entram por senha, com troca obrigatoria', async () => {
  const { centralizeAccess } = await import('../scripts/centralize-access.js');
  const { createSession, createUser } = await import('../repositories/userRepository.js');
  const { default: authRouter } = await import('../routes/auth.js');
  const old = await createUser({ username: 'pedro', name: 'Pedro', email: null, password: temporary, role: 'ADMIN', active: true });
  await createUser({ username: 'ulysses', name: 'Ulysses', email: null, password: 'old-value-123', role: 'ADMIN', active: true });
  await createSession(old.id);

  const client = await pool!.connect();
  try {
    assert.equal(await centralizeAccess(client, temporary), true);
    assert.equal(await centralizeAccess(client, 'another-value'), false);
  } finally {
    client.release();
  }
  assert.equal((await pool!.query('SELECT 1 FROM app_sessions')).rowCount, 0);
  assert.equal((await pool!.query(`SELECT 1 FROM app_users WHERE username = 'pedro' AND active`)).rowCount, 1);

  const app = express();
  app.use(express.json());
  app.use('/auth', authRouter);
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/auth`;
  const post = (path: string, body: unknown, token?: string) => fetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const login = (identifier: string, password: string) => post('/login', { identifier, password });
  process.env.NETIV_MODULOS_ATIVOS = 'nenhum';
  try {
    assert.equal((await login('pedro', temporary)).status, 401);
    for (const username of ['ulysses', 'qmape']) {
      const response = await login(username, temporary);
      assert.equal(response.status, 200);
      const body = await response.json() as { token: string; user: { role: string; mustChangePassword: boolean } };
      assert.equal(body.user.role, 'ADMIN');
      assert.equal(body.user.mustChangePassword, true);
      const next = `new-${username}-value`;
      const changed = await post('/change-password', { currentPassword: temporary, newPassword: next, confirmPassword: next }, body.token);
      assert.equal(changed.status, 200);
      assert.equal((await login(username, temporary)).status, 401);
      assert.equal((await login(username, next)).status, 200);
    }
    process.env.NETIV_MODULOS_ATIVOS = 'acessos';
    assert.equal((await login('pedro', temporary)).status, 200);
  } finally {
    delete process.env.NETIV_MODULOS_ATIVOS;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
