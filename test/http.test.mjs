import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WatershedService } from '../src/service.mjs';
import { createApp } from '../src/http.mjs';
import { ARCHIVE } from './helpers.mjs';

async function withServer(fn) {
  const svc = await WatershedService.fromArchive(ARCHIVE, {
    clock: () => new Date('2026-06-30T09:00:00Z')
  });
  const app = createApp(svc);
  const { createServer } = await import('node:http');
  const server = createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  try {
    await fn({ base, svc });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function call(base, method, path, { actor = null, body = null } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (actor) {
    headers['x-actor-id'] = actor.id;
    headers['x-actor-role'] = actor.role;
    if (actor.unit) headers['x-unit'] = actor.unit;
  }
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const coord = { id: 'coord-1', role: 'coordinator' };
const riverA = { id: 'u-a', role: 'unit', unit: 'river-a' };

test('HTTP 适配：公开查询无需身份，受限写入需要身份', async () => {
  await withServer(async ({ base }) => {
    const health = await call(base, 'GET', '/health');
    assert.equal(health.status, 200);
    const pub = await call(base, 'GET', '/public/grids/g8?asOf=2026-06-30');
    assert.equal(pub.status, 200);
    assert.equal(pub.body.primary, 'river-a');
    const denied = await call(base, 'POST', '/incidents', {
      body: { observationIds: ['OB4'] }
    });
    assert.equal(denied.status, 401);
  });
});

test('HTTP 适配：完整经办流程与错误码', async () => {
  await withServer(async ({ base }) => {
    const created = await call(base, 'POST', '/incidents', {
      actor: coord,
      body: { observationIds: ['OB4', 'OB2'], confirmSameObject: true }
    });
    assert.equal(created.status, 201);
    const incidentId = created.body.incidentId;
    const decided = await call(base, 'POST', `/incidents/${incidentId}/recheck`, {
      actor: coord,
      body: { grids: ['g8'] }
    });
    assert.equal(decided.status, 200);
    assert.equal(decided.body.parts.g8.recheck.deadline, '2026-07-04');

    const order = await call(base, 'POST', '/orders', {
      actor: riverA,
      body: { incidentId, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a' }
    });
    assert.equal(order.status, 201);
    const started = await call(base, 'POST', `/orders/${order.body.id}/start`, {
      actor: riverA, body: { onDate: '2026-06-30' }
    });
    assert.equal(started.status, 200);
    const visit = await call(base, 'POST', `/orders/${order.body.id}/visits`, {
      actor: riverA,
      body: { visitedOn: '2026-06-30', results: [{ grid: 'g8', outcome: 'completed' }] }
    });
    assert.equal(visit.status, 201);
    const accepted = await call(base, 'POST', `/visits/${visit.body.id}/decisions`, {
      actor: riverA,
      body: { onDate: '2026-06-30', decisions: [{ grid: 'g8', accepted: true }] }
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.acceptance[0].accepted, true);

    const conflict = await call(base, 'POST', '/orders', {
      actor: riverA,
      body: { incidentId, grids: ['g8'], plannedOn: '2026-06-30', coordinator: 'c-a' }
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error, 'CONFLICT');

    const wrongUnit = await call(base, 'POST', '/orders', {
      actor: riverA,
      body: { incidentId, grids: ['g8'], plannedOn: '2026-07-02', coordinator: 'c-a' }
    });
    assert.equal(wrongUnit.status, 403);

    const unknown = await call(base, 'GET', '/nope');
    assert.equal(unknown.status, 404);
  });
});
