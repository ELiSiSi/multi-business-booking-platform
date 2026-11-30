import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '../..');

function parseArgs(argv) {
  const opts = {
    baseUrl: 'http://localhost:3000',
    adminEmail: 'admin@reservio.local',
    adminPassword: 'AdminPassword!123',
    users: 50,
    maxConcurrency: 100,
    healthSeconds: 4,
    verifyWorker: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base-url' && argv[i + 1]) {
      opts.baseUrl = argv[++i].replace(/\/+$/, '');
    } else if (arg === '--admin-email' && argv[i + 1]) {
      opts.adminEmail = argv[++i];
    } else if (arg === '--admin-password' && argv[i + 1]) {
      opts.adminPassword = argv[++i];
    } else if (arg === '--users' && argv[i + 1]) {
      opts.users = Math.max(10, Number(argv[++i]));
    } else if (arg === '--max-concurrency' && argv[i + 1]) {
      opts.maxConcurrency = Math.max(10, Number(argv[++i]));
    } else if (arg === '--health-seconds' && argv[i + 1]) {
      opts.healthSeconds = Math.max(1, Number(argv[++i]));
    } else if (arg === '--verify-worker') {
      opts.verifyWorker = true;
    }
  }

  return opts;
}

function loadEnvFile(envPath) {
  const values = {};
  if (!fs.existsSync(envPath)) {
    throw new Error(`.env file not found at ${envPath}`);
  }

  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    values[key] = val;
  }

  return values;
}

function base64Url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function signEd25519Jwt({ sub, role, issuer, audience, privateKey }) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: 'EdDSA', typ: 'JWT' }));
  const payload = base64Url(
    JSON.stringify({
      sub,
      role,
      iss: issuer,
      aud: audience,
      iat: now,
      exp: now + 900,
    }),
  );
  const signingInput = `${header}.${payload}`;
  const sig = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privateKey);
  return `${signingInput}.${base64Url(sig)}`;
}

function execComposePostgres(sql) {
  return execFileSync(
    'docker',
    [
      'compose',
      'exec',
      '-T',
      'postgres',
      'sh',
      '-lc',
      'psql -X -qAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
    ],
    {
      cwd: REPO_ROOT,
      input: sql,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
}

function execComposeRedis(args) {
  return execFileSync(
    'docker',
    ['compose', 'exec', '-T', 'redis', 'redis-cli', ...args],
    {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );
}

function clearRateLimitKeysInRedis() {
  const keysRaw = execComposeRedis([
    '--scan',
    '--pattern',
    'reservio:api:rate-limit:*',
  ]);
  const keys = keysRaw
    .split(/\r?\n/)
    .map((k) => k.trim())
    .filter(Boolean);

  if (keys.length === 0) return 0;

  for (let i = 0; i < keys.length; i += 200) {
    execComposeRedis(['DEL', ...keys.slice(i, i + 200)]);
  }
  return keys.length;
}

function makeRequester(baseUrl) {
  const url = new URL(baseUrl);
  const isHttps = url.protocol === 'https:';
  const transport = isHttps ? https : http;
  const agent = new transport.Agent({
    keepAlive: true,
    maxSockets: 512,
    maxFreeSockets: 128,
  });

  function request(method, reqPath, { headers = {}, body = null } = {}) {
    return new Promise((resolve) => {
      const started = performance.now();
      let payload = null;
      const reqHeaders = { ...headers };

      if (body !== null && body !== undefined) {
        payload = typeof body === 'string' ? body : JSON.stringify(body);
        reqHeaders['Content-Type'] = 'application/json';
        reqHeaders['Content-Length'] = Buffer.byteLength(payload);
      } else if (method === 'POST' || method === 'PATCH' || method === 'PUT') {
        payload = '{}';
        reqHeaders['Content-Type'] = 'application/json';
        reqHeaders['Content-Length'] = 2;
      }

      const req = transport.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (isHttps ? 443 : 80),
          path: reqPath,
          method,
          headers: reqHeaders,
          agent,
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const elapsedMs = performance.now() - started;
            const raw = Buffer.concat(chunks).toString('utf8');
            let json = null;
            try {
              json = raw ? JSON.parse(raw) : null;
            } catch {
              // Non-JSON response kept as raw.
            }
            resolve({
              statusCode: res.statusCode ?? 0,
              headers: res.headers,
              body: json,
              raw,
              elapsedMs,
              error: null,
            });
          });
        },
      );

      req.setTimeout(30_000, () => {
        req.destroy(new Error('Request timeout (30s)'));
      });

      req.on('error', (err) => {
        resolve({
          statusCode: 0,
          headers: {},
          body: null,
          raw: '',
          elapsedMs: performance.now() - started,
          error: err.message,
        });
      });

      if (payload !== null) {
        req.write(payload);
      }
      req.end();
    });
  }

  return {
    request,
    close: () => agent.destroy(),
  };
}

function summarizeLatencies(samples) {
  if (samples.length === 0) {
    return { p50: 0, p95: 0, p99: 0, max: 0, avg: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    p50: Number(pick(0.5).toFixed(2)),
    p95: Number(pick(0.95).toFixed(2)),
    p99: Number(pick(0.99).toFixed(2)),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    avg: Number((sum / sorted.length).toFixed(2)),
  };
}

function countByStatus(results) {
  const counts = {};
  for (const r of results) {
    const k = String(r.statusCode);
    counts[k] = (counts[k] ?? 0) + 1;
  }
  return counts;
}

async function runSustainedBenchmark(api, { label, method, path: reqPath, concurrency, durationSec }) {
  const latencies = [];
  const statuses = {};
  let total = 0;
  let netErrors = 0;

  const stopAt = performance.now() + durationSec * 1000;
  const started = performance.now();

  async function worker() {
    while (performance.now() < stopAt) {
      const res = await api.request(method, reqPath);
      total += 1;
      latencies.push(res.elapsedMs);
      const code = String(res.statusCode);
      statuses[code] = (statuses[code] ?? 0) + 1;
      if (res.statusCode === 0) netErrors += 1;
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const elapsedSec = (performance.now() - started) / 1000;
  const rps = total / elapsedSec;
  const stats = summarizeLatencies(latencies);
  const server5xx = Object.entries(statuses)
    .filter(([code]) => Number(code) >= 500)
    .reduce((acc, [, count]) => acc + count, 0);

  console.log(
    `  [${label}] concurrency=${concurrency}, duration=${elapsedSec.toFixed(2)}s, total=${total}, RPS=${rps.toFixed(1)}, ` +
      `p50=${stats.p50}ms, p95=${stats.p95}ms, p99=${stats.p99}ms, max=${stats.max}ms, statuses=${JSON.stringify(statuses)}`,
  );

  return { label, concurrency, total, rps, stats, statuses, server5xx, netErrors };
}

function assertOrFail(failures, name, condition, detail = '') {
  if (condition) {
    console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ''}`);
  } else {
    console.error(`  [FAIL] ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(`${name}${detail ? `: ${detail}` : ''}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const env = loadEnvFile(path.join(REPO_ROOT, '.env'));

  if (!env.ACCESS_TOKEN_PRIVATE_KEY) {
    throw new Error('ACCESS_TOKEN_PRIVATE_KEY missing in .env');
  }

  const pem = env.ACCESS_TOKEN_PRIVATE_KEY.replace(/\\n/g, '\n');
  const privateKey = crypto.createPrivateKey(pem);
  const issuer = env.JWT_ISSUER || 'reservio';
  const audience = env.JWT_AUDIENCE || 'reservio-api';

  const api = makeRequester(opts.baseUrl);
  const failures = [];
  const loadTag = `load-${Date.now()}`;

  let businessId = null;
  let customerIds = [];
  const resourceIds = [];

  try {
    console.log('=================================================================');
    console.log('  RESERVIO LIVE DOCKER LOAD, CONCURRENCY & CAPACITY BENCHMARK');
    console.log('=================================================================');
    console.log(`  Target URL:      ${opts.baseUrl}`);
    console.log(`  Virtual Users:   ${opts.users}`);
    console.log(`  Max Concurrency: ${opts.maxConcurrency}`);
    console.log('');

    // ---------------------------------------------------------------
    // 0. Health & Readiness + Admin Login
    // ---------------------------------------------------------------
    const health = await api.request('GET', '/health');
    assertOrFail(failures, 'GET /health returns 200', health.statusCode === 200);
    if (health.statusCode !== 200) return;

    const ready = await api.request('GET', '/ready');
    assertOrFail(
      failures,
      'GET /ready healthy (Postgres + Redis)',
      ready.statusCode === 200 &&
        ready.body?.checks?.postgres === true &&
        ready.body?.checks?.redis === true,
    );

    clearRateLimitKeysInRedis();

    const adminLogin = await api.request('POST', '/api/v1/auth/login', {
      body: { email: opts.adminEmail, password: opts.adminPassword },
    });
    assertOrFail(failures, 'Admin login (200)', adminLogin.statusCode === 200);
    if (adminLogin.statusCode !== 200) return;

    const adminHeaders = { Authorization: `Bearer ${adminLogin.body.accessToken}` };

    // ---------------------------------------------------------------
    // 1. Setup Catalog + Seed N Virtual Users in Postgres
    // ---------------------------------------------------------------
    const bizRes = await api.request('POST', '/businesses', {
      headers: adminHeaders,
      body: {
        name: `Load Benchmark ${loadTag}`,
        timezone: 'UTC',
        slotGranularityMinutes: 15,
        defaultBufferMinutes: 0,
      },
    });
    assertOrFail(failures, 'Setup load business (201)', bizRes.statusCode === 201);
    if (bizRes.statusCode !== 201) return;
    businessId = bizRes.body.data.id;

    const locRes = await api.request('POST', `/businesses/${businessId}/locations`, {
      headers: adminHeaders,
      body: { name: 'Load-Loc', timezone: 'UTC' },
    });
    const locationId = locRes.body.data.id;

    const svcRes = await api.request(
      'POST',
      `/businesses/${businessId}/locations/${locationId}/services`,
      {
        headers: adminHeaders,
        body: {
          name: 'Load-Service-30m',
          durationMinutes: 30,
          priceCents: 5000,
          currency: 'USD',
        },
      },
    );
    const serviceId = svcRes.body.data.id;

    // Create 10 resources for parallel throughput + 1 buffer=15 resource.
    const resourceCount = Math.max(10, Math.ceil(opts.users / 5));
    for (let i = 0; i < resourceCount; i += 1) {
      const rRes = await api.request(
        'POST',
        `/businesses/${businessId}/locations/${locationId}/resources`,
        {
          headers: adminHeaders,
          body: { name: `Load-Res-${i + 1}`, bufferMinutes: 0 },
        },
      );
      const rId = rRes.body.data.id;
      resourceIds.push(rId);

      await api.request(
        'POST',
        `/businesses/${businessId}/locations/${locationId}/services/${serviceId}/resources/${rId}`,
        { headers: adminHeaders },
      );

      for (let weekday = 1; weekday <= 7; weekday += 1) {
        await api.request(
          'POST',
          `/businesses/${businessId}/locations/${locationId}/resources/${rId}/availability-rules`,
          {
            headers: adminHeaders,
            body: {
              weekday,
              type: 'OPEN',
              startTime: '00:00',
              endTime: '23:59',
            },
          },
        );
      }
    }

    const bufRes = await api.request(
      'POST',
      `/businesses/${businessId}/locations/${locationId}/resources`,
      {
        headers: adminHeaders,
        body: { name: 'Load-Res-Buffer15', bufferMinutes: 15 },
      },
    );
    const bufferResourceId = bufRes.body.data.id;
    resourceIds.push(bufferResourceId);
    await api.request(
      'POST',
      `/businesses/${businessId}/locations/${locationId}/services/${serviceId}/resources/${bufferResourceId}`,
      { headers: adminHeaders },
    );
    for (let weekday = 1; weekday <= 7; weekday += 1) {
      await api.request(
        'POST',
        `/businesses/${businessId}/locations/${locationId}/resources/${bufferResourceId}/availability-rules`,
        {
          headers: adminHeaders,
          body: { weekday, type: 'OPEN', startTime: '08:00', endTime: '20:00' },
        },
      );
    }

    // Seed opts.users active customers directly in Postgres and mint real Ed25519 JWTs.
    const totalCustomers = Math.max(opts.users, 25);
    const userInserts = [];
    const virtualUsers = [];
    for (let i = 0; i < totalCustomers; i += 1) {
      const id = crypto.randomUUID();
      const email = `${loadTag}-u${i}@load.test`;
      userInserts.push(
        `('${id}', '${email}', '$argon2id$v=19$m=19456,t=2,p=1$loadtestplaceholder', 'Load User ${i}', 'customer', 'ACTIVE', NOW(), NOW())`,
      );
      virtualUsers.push({
        id,
        email,
        token: signEd25519Jwt({ sub: id, role: 'customer', issuer, audience, privateKey }),
      });
    }
    customerIds = virtualUsers.map((u) => u.id);

    execComposePostgres(
      `INSERT INTO "User" ("id", "email", "passwordHash", "fullName", "role", "status", "createdAt", "updatedAt") VALUES ${userInserts.join(', ')};`,
    );
    console.log(`  Seeded ${totalCustomers} distinct active customers + ${resourceIds.length} resources.\n`);

    // ---------------------------------------------------------------
    // 2. Same-Slot Concurrency Storm: 10 requests at exact same time
    // ---------------------------------------------------------------
    console.log('--- 1) Same-Slot Concurrency Storm (10 distinct users -> 1 slot) ---');
    const storm10Start = performance.now();
    const storm10 = await Promise.all(
      virtualUsers.slice(0, 10).map((user) =>
        api.request('POST', '/bookings', {
          headers: { Authorization: `Bearer ${user.token}` },
          body: {
            businessId,
            locationId,
            resourceId: resourceIds[0],
            serviceId,
            startAt: '2032-03-10T10:00:00.000Z',
          },
        }),
      ),
    );
    const storm10Ms = performance.now() - storm10Start;
    const storm10Stats = summarizeLatencies(storm10.map((r) => r.elapsedMs));
    const storm10Counts = countByStatus(storm10);
    console.log(
      `  Result: ${JSON.stringify(storm10Counts)}, wall=${storm10Ms.toFixed(1)}ms, p50=${storm10Stats.p50}ms, p95=${storm10Stats.p95}ms, max=${storm10Stats.max}ms`,
    );
    assertOrFail(failures, '10-way simultaneous storm: 1 winner (201)', storm10Counts['201'] === 1, JSON.stringify(storm10Counts));
    assertOrFail(failures, '10-way simultaneous storm: 9 conflicts (409)', storm10Counts['409'] === 9, JSON.stringify(storm10Counts));
    assertOrFail(failures, '10-way simultaneous storm: 0 x 5xx', !Object.keys(storm10Counts).some((c) => Number(c) >= 500));

    // ---------------------------------------------------------------
    // 3. Heavy Same-Slot Concurrency Storm: 25 users -> 1 slot
    // ---------------------------------------------------------------
    console.log('\n--- 2) Heavy Same-Slot Concurrency Storm (25 distinct users -> 1 slot) ---');
    const storm25Start = performance.now();
    const storm25 = await Promise.all(
      virtualUsers.slice(0, 25).map((user) =>
        api.request('POST', '/bookings', {
          headers: { Authorization: `Bearer ${user.token}` },
          body: {
            businessId,
            locationId,
            resourceId: resourceIds[0],
            serviceId,
            startAt: '2032-03-11T10:00:00.000Z',
          },
        }),
      ),
    );
    const storm25Ms = performance.now() - storm25Start;
    const storm25Stats = summarizeLatencies(storm25.map((r) => r.elapsedMs));
    const storm25Counts = countByStatus(storm25);
    console.log(
      `  Result: ${JSON.stringify(storm25Counts)}, wall=${storm25Ms.toFixed(1)}ms, p50=${storm25Stats.p50}ms, p95=${storm25Stats.p95}ms, max=${storm25Stats.max}ms`,
    );
    assertOrFail(failures, '25-way simultaneous storm: 1 winner (201)', storm25Counts['201'] === 1, JSON.stringify(storm25Counts));
    assertOrFail(failures, '25-way simultaneous storm: 24 conflicts (409)', storm25Counts['409'] === 24, JSON.stringify(storm25Counts));

    // ---------------------------------------------------------------
    // 4. Buffer Race (15m trailing buffer) with 10 simultaneous requests
    // ---------------------------------------------------------------
    console.log('\n--- 3) Buffer Concurrency Storm (10 requests on [10:40 vs 10:45]) ---');
    const bufAnchor = await api.request('POST', '/bookings', {
      headers: { Authorization: `Bearer ${virtualUsers[0].token}` },
      body: {
        businessId,
        locationId,
        resourceId: bufferResourceId,
        serviceId,
        startAt: '2032-03-12T10:00:00.000Z',
      },
    });
    assertOrFail(failures, 'Buffer anchor 10:00-10:30 (+15m) created (201)', bufAnchor.statusCode === 201);

    const bufRequests = [];
    for (let i = 0; i < 5; i += 1) {
      bufRequests.push(
        api.request('POST', '/bookings', {
          headers: { Authorization: `Bearer ${virtualUsers[i + 1].token}` },
          body: {
            businessId,
            locationId,
            resourceId: bufferResourceId,
            serviceId,
            startAt: '2032-03-12T10:40:00.000Z',
          },
        }),
      );
    }
    for (let i = 0; i < 5; i += 1) {
      bufRequests.push(
        api.request('POST', '/bookings', {
          headers: { Authorization: `Bearer ${virtualUsers[i + 6].token}` },
          body: {
            businessId,
            locationId,
            resourceId: bufferResourceId,
            serviceId,
            startAt: '2032-03-12T10:45:00.000Z',
          },
        }),
      );
    }
    const bufResults = await Promise.all(bufRequests);
    const bufBlocked = countByStatus(bufResults.slice(0, 5));
    const bufExact = countByStatus(bufResults.slice(5, 10));
    console.log(`  10:40 (inside buffer): ${JSON.stringify(bufBlocked)} | 10:45 (exact boundary): ${JSON.stringify(bufExact)}`);
    assertOrFail(failures, '10:40 all 5 rejected (409)', bufBlocked['409'] === 5);
    assertOrFail(failures, '10:45 exactly 1 won + 4 conflicted', bufExact['201'] === 1 && bufExact['409'] === 4);

    // ---------------------------------------------------------------
    // 5. Raw API & DB Readiness Throughput (Max RPS Sweep)
    // ---------------------------------------------------------------
    console.log('\n--- 4) Raw HTTP & DB Readiness Throughput Benchmark (RPS) ---');
    const concLevels = [25, 100];
    if (opts.maxConcurrency >= 150) concLevels.push(opts.maxConcurrency);

    const healthBenchmarks = [];
    for (const c of concLevels) {
      const hRes = await runSustainedBenchmark(api, {
        label: 'GET /health',
        method: 'GET',
        path: '/health',
        concurrency: c,
        durationSec: opts.healthSeconds,
      });
      healthBenchmarks.push(hRes);
      assertOrFail(failures, `GET /health c=${c} has zero 5xx/net errors`, hRes.server5xx === 0 && hRes.netErrors === 0);
    }

    const readyBench = await runSustainedBenchmark(api, {
      label: 'GET /ready (DB+Redis)',
      method: 'GET',
      path: '/ready',
      concurrency: 50,
      durationSec: opts.healthSeconds,
    });
    assertOrFail(failures, 'GET /ready c=50 has zero 5xx/net errors', readyBench.server5xx === 0 && readyBench.netErrors === 0);

    // ---------------------------------------------------------------
    // 6. Public GET /availability Cached Burst + Rate Limit (120/min)
    // ---------------------------------------------------------------
    console.log('\n--- 5) Public GET /availability Cache Burst & 429 Rate-Limit Check ---');
    clearRateLimitKeysInRedis();
    const availPath = `/businesses/${businessId}/locations/${locationId}/resources/${resourceIds[1]}/services/${serviceId}/availability?date=2032-03-15`;
    await api.request('GET', availPath);
    const warmCheck = await api.request('GET', availPath);
    assertOrFail(failures, 'Availability cache warmed (cached=true)', warmCheck.statusCode === 200 && warmCheck.body?.data?.cached === true);

    const burstStart = performance.now();
    const availBurst = await Promise.all(
      Array.from({ length: 140 }, () => api.request('GET', availPath)),
    );
    const burstMs = performance.now() - burstStart;
    const availCounts = countByStatus(availBurst);
    const avail200Latencies = summarizeLatencies(
      availBurst.filter((r) => r.statusCode === 200).map((r) => r.elapsedMs),
    );
    console.log(
      `  140 burst requests in ${burstMs.toFixed(1)}ms => ${JSON.stringify(availCounts)} | 200 p50=${avail200Latencies.p50}ms, p95=${avail200Latencies.p95}ms`,
    );
    assertOrFail(failures, 'Public availability enforces 120/min limit with 429', (availCounts['429'] ?? 0) >= 15 && (availCounts['200'] ?? 0) >= 100);
    assertOrFail(failures, 'Public availability burst has 0 x 5xx', !Object.keys(availCounts).some((c) => Number(c) >= 500));

    // ---------------------------------------------------------------
    // 7. Multi-User Concurrent Bookings Ramp (10 -> 25 -> 50 Users Simultaneously)
    // ---------------------------------------------------------------
    console.log('\n--- 6) Multi-User Parallel Booking Capacity Ramp ---');
    clearRateLimitKeysInRedis();

    const rampLevels = [10, 25, opts.users].filter((v, idx, arr) => v <= totalCustomers && arr.indexOf(v) === idx);
    const rampResults = [];

    for (let stageIdx = 0; stageIdx < rampLevels.length; stageIdx += 1) {
      const nUsers = rampLevels[stageIdx];
      const day = 16 + stageIdx;
      const stageDate = `2032-04-${String(day).padStart(2, '0')}`;

      const tStart = performance.now();
      const stageResponses = await Promise.all(
        Array.from({ length: nUsers }, (_, i) => {
          const user = virtualUsers[i];
          const resId = resourceIds[i % resourceCount];
          const slotOffsetHours = Math.floor(i / resourceCount);
          const hour = 1 + slotOffsetHours;
          return api.request('POST', '/bookings', {
            headers: { Authorization: `Bearer ${user.token}` },
            body: {
              businessId,
              locationId,
              resourceId: resId,
              serviceId,
              startAt: `${stageDate}T${String(hour).padStart(2, '0')}:00:00.000Z`,
            },
          });
        }),
      );
      const tMs = performance.now() - tStart;
      const counts = countByStatus(stageResponses);
      const stats = summarizeLatencies(stageResponses.map((r) => r.elapsedMs));
      const throughput = (nUsers / (tMs / 1000)).toFixed(1);

      console.log(
        `  [${nUsers} concurrent users] ${JSON.stringify(counts)}, wall=${tMs.toFixed(1)}ms, rate=${throughput} bookings/sec, ` +
          `p50=${stats.p50}ms, p95=${stats.p95}ms, p99=${stats.p99}ms, max=${stats.max}ms`,
      );
      assertOrFail(
        failures,
        `Multi-user ramp (${nUsers} concurrent bookings): all 201`,
        counts['201'] === nUsers,
        JSON.stringify(counts),
      );
      rampResults.push({ nUsers, throughput, stats, counts });
    }

    // Also run mixed read+write+cancel cycle across opts.users concurrent users.
    console.log(`\n--- 7) Mixed Concurrent Lifecycle (${opts.users} concurrent users: create -> read -> cancel) ---`);
    const mixStart = performance.now();
    const mixLatencies = [];
    let mixPassed = 0;
    let mixErrors = 0;

    await Promise.all(
      Array.from({ length: opts.users }, async (_, i) => {
        const user = virtualUsers[i];
        const resId = resourceIds[i % resourceCount];
        const hour = 1 + Math.floor(i / resourceCount);
        const slot = `2032-05-05T${String(hour).padStart(2, '0')}:00:00.000Z`;

        const cRes = await api.request('POST', '/bookings', {
          headers: { Authorization: `Bearer ${user.token}` },
          body: { businessId, locationId, resourceId: resId, serviceId, startAt: slot },
        });
        mixLatencies.push(cRes.elapsedMs);
        if (cRes.statusCode !== 201) {
          mixErrors += 1;
          return;
        }

        const bId = cRes.body.data.id;
        const gRes = await api.request('GET', `/bookings/${bId}`, {
          headers: { Authorization: `Bearer ${user.token}` },
        });
        mixLatencies.push(gRes.elapsedMs);

        const xRes = await api.request('POST', `/bookings/${bId}/cancel`, {
          headers: { Authorization: `Bearer ${user.token}` },
          body: { reason: 'Load test cancel' },
        });
        mixLatencies.push(xRes.elapsedMs);

        if (gRes.statusCode === 200 && xRes.statusCode === 200) {
          mixPassed += 1;
        } else {
          mixErrors += 1;
        }
      }),
    );

    const mixSec = (performance.now() - mixStart) / 1000;
    const mixOps = opts.users * 3;
    const mixStats = summarizeLatencies(mixLatencies);
    console.log(
      `  Result: ${mixPassed}/${opts.users} full flows ok, total_reqs=${mixOps}, RPS=${(mixOps / mixSec).toFixed(1)}, ` +
        `p50=${mixStats.p50}ms, p95=${mixStats.p95}ms, max=${mixStats.max}ms, errors=${mixErrors}`,
    );
    assertOrFail(failures, `Mixed ${opts.users}-user create->read->cancel flow`, mixPassed === opts.users && mixErrors === 0);

    // ---------------------------------------------------------------
    // 8. Optional Live Worker Pending-Expiration E2E
    // ---------------------------------------------------------------
    if (opts.verifyWorker) {
      console.log('\n--- 8) Live Docker Worker Pending-Expiration E2E ---');
      const wSlot = '2032-06-01T12:00:00.000Z';
      const wRes = await api.request('POST', '/bookings', {
        headers: { Authorization: `Bearer ${virtualUsers[0].token}` },
        body: {
          businessId,
          locationId,
          resourceId: resourceIds[0],
          serviceId,
          startAt: wSlot,
        },
      });
      assertOrFail(failures, 'Worker E2E booking created (201)', wRes.statusCode === 201);

      if (wRes.statusCode === 201) {
        const wId = wRes.body.data.id;
        execComposePostgres(
          `UPDATE "Booking" SET "pendingExpiresAt" = NOW() - INTERVAL '5 seconds' WHERE "id" = '${wId}';`,
        );
        console.log(`  Waiting up to 75s for live Worker repeatable expiration sweep (booking=${wId})...`);

        let expired = false;
        const waitStarted = performance.now();
        while (performance.now() - waitStarted < 75_000) {
          await new Promise((r) => setTimeout(r, 2000));
          const check = await api.request('GET', `/bookings/${wId}`, {
            headers: { Authorization: `Bearer ${virtualUsers[0].token}` },
          });
          if (
            check.statusCode === 200 &&
            check.body?.data?.status === 'cancelled' &&
            check.body?.data?.cancellationReason === 'EXPIRATION_TIMEOUT'
          ) {
            expired = true;
            console.log(
              `  Live Worker cancelled booking after ${((performance.now() - waitStarted) / 1000).toFixed(1)}s!`,
            );
            break;
          }
        }
        assertOrFail(failures, 'Live Docker Worker expired pending booking cleanly', expired);
      }
    }

    // ---------------------------------------------------------------
    // Summary Table
    // ---------------------------------------------------------------
    console.log('\n=================================================================');
    console.log('  BENCHMARK SUMMARY');
    console.log('=================================================================');
    for (const b of healthBenchmarks) {
      console.log(`  GET /health (c=${b.concurrency}): ${b.rps.toFixed(1)} RPS | p50=${b.stats.p50}ms | p95=${b.stats.p95}ms`);
    }
    console.log(`  GET /ready (c=50):  ${readyBench.rps.toFixed(1)} RPS | p50=${readyBench.stats.p50}ms | p95=${readyBench.stats.p95}ms`);
    for (const r of rampResults) {
      console.log(
        `  POST /bookings (${r.nUsers} concurrent users): ${r.throughput} bookings/sec | p50=${r.stats.p50}ms | p95=${r.stats.p95}ms`,
      );
    }
  } finally {
    // Cleanup DB + Redis fixtures safely without leaving load-test rows behind.
    try {
      clearRateLimitKeysInRedis();
    } catch {
      // Ignore cleanup errors if Redis unavailable.
    }

    if (businessId || customerIds.length > 0) {
      const cleanupParts = [];
      if (businessId) {
        cleanupParts.push(`DELETE FROM "Booking" WHERE "businessId" = '${businessId}';`);
        cleanupParts.push(`DELETE FROM "Business" WHERE "id" = '${businessId}';`);
      }
      if (customerIds.length > 0) {
        const quotedIds = customerIds.map((id) => `'${id}'`).join(',');
        cleanupParts.push(`DELETE FROM "IdempotencyKey" WHERE "actorId" IN (${quotedIds});`);
        cleanupParts.push(`DELETE FROM "User" WHERE "id" IN (${quotedIds});`);
      }
      try {
        execComposePostgres(cleanupParts.join('\n'));
      } catch (err) {
        console.error(`  [WARN] DB cleanup warning: ${err.message}`);
      }
    }

    api.close();
  }

  console.log('');
  if (failures.length > 0) {
    console.error(`  Load benchmark finished with ${failures.length} failure(s).`);
    process.exit(1);
  }
  console.log('  ALL LOAD, CONCURRENCY & CAPACITY CHECKS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
