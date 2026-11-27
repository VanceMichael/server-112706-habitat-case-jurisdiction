import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { DomainError } from './domain/errors.mjs';
import { WatershedService } from './service.mjs';

/**
 * 最小 HTTP 适配层：身份从请求头读取，全部业务规则仍由 WatershedService 承担。
 * 请求头：x-actor-id、x-actor-role（coordinator|observer|unit）、x-unit（管护单位身份）。
 * 所有查询可带 ?asOf=YYYY-MM-DD 以按某一日核对责任与时限。
 */
export function createApp(service) {
  return async function handle(request, response) {
    try {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const principal = readPrincipal(request);
      const body = await readBody(request);
      const result = await dispatch(service, principal, request.method, url, body);
      send(response, result.status ?? 200, result.body);
    } catch (error) {
      if (error instanceof DomainError) {
        send(response, error.status, { error: error.code, message: error.message, details: error.details });
        return;
      }
      if (error instanceof TypeError) {
        send(response, 400, { error: 'BAD_REQUEST', message: error.message });
        return;
      }
      send(response, 500, { error: 'INTERNAL', message: error.message });
    }
  };
}

export function listen(service, port = 3000, host = '127.0.0.1') {
  const server = createServer(createApp(service));
  return new Promise(resolve => {
    server.listen(port, host, () => resolve(server));
  });
}

function readPrincipal(request) {
  const id = request.headers['x-actor-id'];
  const role = request.headers['x-actor-role'];
  if (!id && !role) return null;
  return { id, role, unit: request.headers['x-unit'] };
}

async function readBody(request) {
  if (request.method === 'GET' || request.method === 'DELETE') return {};
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new TypeError('请求体必须是 JSON');
  }
}

function send(response, status, body) {
  const payload = body === undefined ? '' : JSON.stringify(body, null, 2);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload)
  });
  response.end(payload);
}

async function dispatch(service, principal, method, url, body) {
  const segments = url.pathname.split('/').filter(Boolean);
  const asOf = url.searchParams.get('asOf') ?? undefined;
  const [root, a, b, c] = segments;

  if (method === 'GET' && root === 'health') return { body: { ok: true } };

  // 公开查询：只返回可公开网格与进度
  if (method === 'GET' && root === 'public' && a === 'grids') {
    return { body: service.publicGrid(b, asOf) };
  }

  // 观察记录
  if (method === 'POST' && root === 'observations') {
    return { status: 201, body: service.submitObservation(principal, body) };
  }
  if (method === 'POST' && root === 'observations' && a === 'correct') {
    return { status: 201, body: service.correctObservation(principal, body) };
  }

  // 观察事项
  if (root === 'incidents') {
    if (method === 'POST' && !a) return { status: 201, body: service.createIncident(principal, body) };
    if (method === 'GET' && a && !b) return { body: service.caseFile(principal, a, asOf) };
    if (method === 'POST' && b === 'merge') return { body: service.mergeObservations(principal, a, body) };
    if (method === 'POST' && b === 'recheck') return { body: service.decideRecheck(principal, a, body) };
    if (method === 'POST' && b === 'recheck' && c === 'withdraw') {
      return { body: service.withdrawRecheck(principal, a, body) };
    }
    if (method === 'GET' && b === 'handovers') {
      return { body: service.handovers({ incidentId: a, effectiveOn: url.searchParams.get('effectiveOn') }) };
    }
  }

  // 复查计划
  if (root === 'orders') {
    if (method === 'POST' && !a) return { status: 201, body: service.createOrder(principal, body) };
    if (method === 'GET' && a) return { body: service.orderStatus(principal, a) };
    if (method === 'POST' && b === 'start') return { body: service.startOrder(principal, a, body) };
    if (method === 'POST' && b === 'visits') return { status: 201, body: service.submitVisit(principal, a, body) };
    if (method === 'POST' && b === 'coverage' && c === 'reconfirm') {
      return { body: service.reconfirmCoverage(principal, a, body) };
    }
    if (method === 'POST' && b === 'coverage' && c === 'drop') {
      return { body: service.dropCoverage(principal, a, body) };
    }
    if (method === 'POST' && b === 'close') return { body: service.closeOrder(principal, a, body) };
  }

  // 现场记录的证据接纳
  if (method === 'POST' && root === 'visits' && a && b === 'decisions') {
    return { body: service.decideEvidence(principal, a, body) };
  }

  // 队列与单位视图
  if (method === 'GET' && root === 'units' && a === 'queue') {
    return { body: service.unitQueue(principal, asOf) };
  }
  if (method === 'GET' && root === 'units' && a === 'grids' && b) {
    return { body: service.gridCaseView(principal, b, asOf) };
  }

  // 边界与交接
  if (method === 'POST' && root === 'ownership' && a === 'versions') {
    return { status: 201, body: service.addOwnershipVersion(principal, body) };
  }
  if (method === 'POST' && root === 'ownership' && a === 'handovers' && b === 'prepare') {
    return { body: service.prepareHandovers(principal, body.effectiveOn) };
  }
  if (method === 'GET' && root === 'handovers') {
    return {
      body: service.handovers({
        unit: url.searchParams.get('unit'),
        incidentId: url.searchParams.get('incidentId'),
        status: url.searchParams.get('status'),
        effectiveOn: url.searchParams.get('effectiveOn')
      })
    };
  }
  if (method === 'GET' && root === 'handovers' && a === 'gaps') {
    return {
      body: service.handoverGaps({
        effectiveOn: url.searchParams.get('effectiveOn'),
        incidentId: url.searchParams.get('incidentId')
      })
    };
  }
  if (method === 'POST' && root === 'handovers' && a && b === 'confirm') {
    return { body: service.confirmHandover(principal, a, body) };
  }
  if (method === 'GET' && root === 'transfers' && a) {
    return { body: service.transferReport(principal, a) };
  }

  throw new DomainError(404, 'NOT_FOUND', `未知路由 ${method} ${url.pathname}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const service = await WatershedService.fromArchive(
    new URL('../data/watershed-log.json', import.meta.url)
  );
  const port = Number(process.env.PORT ?? 3000);
  await listen(service, port);
  console.log(`流域案件协作服务已启动：http://127.0.0.1:${port}`);
}
