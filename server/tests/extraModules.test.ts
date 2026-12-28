import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { EXTRA_MODULES, getActiveModules } from '../config/modules.js';
import { requireModule, requireModuleForWrites } from '../middleware/requireModule.js';
import apiRouter from '../routes/index.js';
import { processDueScheduledBatchSends } from '../services/whatsappBatchTemplateService.js';

async function withServer(app: express.Express, run: (base: string) => Promise<void>) {
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withModules(value: string, run: () => Promise<void>) {
  const previous = process.env.NETIV_MODULOS_ATIVOS;
  process.env.NETIV_MODULOS_ATIVOS = value;
  try {
    await run();
  } finally {
    if (previous === undefined) delete process.env.NETIV_MODULOS_ATIVOS;
    else process.env.NETIV_MODULOS_ATIVOS = previous;
  }
}

test('variavel de ambiente seleciona os modulos', () => {
  assert.deepEqual(getActiveModules('todos'), [...EXTRA_MODULES]);
  assert.deepEqual(getActiveModules('nenhum'), []);
  assert.deepEqual(getActiveModules(' dashboard, disparo_lote ,xyz'), ['disparo_lote', 'dashboard']);
});

test('rotas respondem 403 desligadas e voltam quando ligadas', async () => {
  const app = express();
  app.use('/dash', requireModule('dashboard'), (_req, res) => void res.json({ ok: true }));
  app.use('/corretores', requireModuleForWrites('corretores'), (_req, res) => void res.json({ ok: true }));
  await withServer(app, async (base) => {
    await withModules('nenhum', async () => {
      assert.equal((await fetch(`${base}/dash`)).status, 403);
      assert.equal((await fetch(`${base}/corretores`)).status, 200);
      assert.equal((await fetch(`${base}/corretores`, { method: 'POST' })).status, 403);
    });
    await withModules('todos', async () => {
      assert.equal((await fetch(`${base}/dash`)).status, 200);
      assert.equal((await fetch(`${base}/corretores`, { method: 'POST' })).status, 200);
    });
  });
});

test('router real: mobile desligado, API do CRM continua exposta', async () => {
  const app = express();
  app.use('/api', apiRouter);
  await withServer(app, async (base) => {
    await withModules('nenhum', async () => {
      assert.equal((await fetch(`${base}/api/mobile/auth/me`)).status, 403);
      assert.notEqual((await fetch(`${base}/api/api/service/enterprises`)).status, 403);
    });
  });
});

test('worker de disparo nao consulta o banco com o modulo desligado', async () => {
  await withModules('nenhum', async () => {
    assert.equal(await processDueScheduledBatchSends(), 0);
  });
});
