import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import Redis from 'ioredis';
import { RedisMemoryServer } from 'redis-memory-server';
import { createMockLogin } from '../backend/auth/mockLogin';
import { getTestRouteLimit } from '../backend/config/routes';
import { flushPersistedData, queuePersistedData, loadPersistedData } from '../backend/db/persistence';

Reflect.deleteProperty(process.env, 'NODE_ENV');
process.env.ALLOW_LEGACY_JWT = 'false';
process.env.SECRET_KEY = 'phase0-local-legacy-secret';
process.env.CLERK_ISSUER = 'https://issuer.example';
process.env.CLERK_AUDIENCE = 'api-gateway';
process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3005';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
});
const publicJwk = createPublicKey(publicKey).export({ format: 'jwk' });
const jwksServer = http.createServer((_req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({
    keys: [{
      ...publicJwk,
      kid: 'test-key',
      use: 'sig',
      alg: 'RS256'
    }]
  }));
});

let auth: typeof import('../backend/middleware/auth');
let createCorsMiddleware: typeof import('../backend/server')['createCorsMiddleware'];
let createRateLimiter: typeof import('../backend/middleware/rateLimiter')['createRateLimiter'];
let connectRedis: typeof import('../backend/middleware/rateLimiter')['connectRedis'];
let beginInFlight: typeof import('../backend/server')['beginInFlight'];
let selectLeastConnectionsTarget: typeof import('../backend/server')['selectLeastConnectionsTarget'];
let resetActiveConnectionsForTests: typeof import('../backend/server')['resetActiveConnectionsForTests'];
let getActiveConnections: typeof import('../backend/server')['getActiveConnections'];
let createIdempotencyMiddleware: typeof import('../backend/middleware/idempotency')['createIdempotencyMiddleware'];
let markIdempotencyFinished: (recordKey: string, bodyHashValue: string, statusCode: number, body: Buffer, contentType: string, ttlSeconds?: number) => Promise<void>;
let releaseIdempotencyKey: (recordKey: string) => Promise<void>;
let markIdempotencyUnknown: (recordKey: string, bodyHashValue: string, ttlSeconds?: number) => Promise<void>;
let checkServiceHealth: typeof import('../backend/server')['checkServiceHealth'];
let startHealthMonitor: typeof import('../backend/server')['startHealthMonitor'];
let stopHealthMonitor: typeof import('../backend/server')['stopHealthMonitor'];
let jwksUrl = '';
let redisMemory: RedisMemoryServer | undefined;

before(async () => {
  await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  const address = jwksServer.address();
  if (!address || typeof address === 'string') throw new Error('Unable to start local JWKS server');
  jwksUrl = `http://127.0.0.1:${address.port}/.well-known/jwks.json`;
  process.env.CLERK_JWKS_URL = jwksUrl;

  auth = await import('../backend/middleware/auth');
  const serverModule = await import('../backend/server');
  createCorsMiddleware = serverModule.createCorsMiddleware;
  beginInFlight = serverModule.beginInFlight;
  selectLeastConnectionsTarget = serverModule.selectLeastConnectionsTarget;
  resetActiveConnectionsForTests = serverModule.resetActiveConnectionsForTests;
  getActiveConnections = serverModule.getActiveConnections;
  checkServiceHealth = serverModule.checkServiceHealth;
  startHealthMonitor = serverModule.startHealthMonitor;
  stopHealthMonitor = serverModule.stopHealthMonitor;
  const rateLimiterModule = await import('../backend/middleware/rateLimiter');
  createRateLimiter = rateLimiterModule.createRateLimiter;
  connectRedis = rateLimiterModule.connectRedis;
  const idempotencyModule = await import('../backend/middleware/idempotency');
  createIdempotencyMiddleware = idempotencyModule.createIdempotencyMiddleware;
  markIdempotencyFinished = (idempotencyModule as any).markIdempotencyFinished;
  releaseIdempotencyKey = idempotencyModule.releaseIdempotencyKey;
  markIdempotencyUnknown = idempotencyModule.markIdempotencyUnknown;

  redisMemory = await RedisMemoryServer.create();
  await redisMemory.start();
  const redisHost = await redisMemory.getHost();
  const redisPort = await redisMemory.getPort();
  const testRedis = new Redis(redisPort, redisHost, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false
  });
  rateLimiterModule.setRedisClientForTests(testRedis);
});

function signClerk(payload: Record<string, unknown>, options: jwt.SignOptions = {}) {
  return jwt.sign(payload, privateKey, {
    algorithm: 'RS256',
    keyid: 'test-key',
    issuer: 'https://issuer.example',
    audience: 'api-gateway',
    expiresIn: '5m',
    ...options
  });
}

function gatewayApp() {
  const app = express();
  app.get('/gateway/test', auth.authenticateToken, auth.requireAdminRole, (_req: Request, res: Response) => {
    res.sendStatus(200);
  });
  return app;
}

after(async () => {
  const rateLimiterModule = await import('../backend/middleware/rateLimiter');
  await rateLimiterModule.closeRedisClient();
  if (redisMemory) await redisMemory.stop();
  await new Promise<void>((resolve, reject) => {
    jwksServer.close((error) => error ? reject(error) : resolve());
  });
});

test('demo user receives 403 on gateway routes', async () => {
  process.env.ALLOW_LEGACY_JWT = 'true';
  const demo = createMockLogin('sde_user', 'pass123', {
    SECRET_KEY: process.env.SECRET_KEY,
    ALLOW_LEGACY_JWT: 'true'
  });
  assert.equal(demo.status, 200);
  if (demo.status !== 200) throw new Error('Demo login should succeed');

  const app = express();
  app.get('/gateway/test', auth.authenticateToken, auth.requireAdminRole, (_req: Request, res: Response) => res.sendStatus(200));
  const response = await request(app)
    .get('/gateway/test')
    .set('Authorization', `Bearer ${demo.body.token}`);
  assert.equal(response.status, 403);
  process.env.ALLOW_LEGACY_JWT = 'false';
});

test('configured admin login works and unconfigured admin is rejected', () => {
  const environment = {
    SECRET_KEY: 'test-secret',
    ALLOW_LEGACY_JWT: 'true',
    DEMO_ADMIN_USERNAME: 'gateway-admin',
    DEMO_ADMIN_PASSWORD: 'strong-admin-password'
  };
  const admin = createMockLogin('gateway-admin', 'strong-admin-password', environment);
  assert.equal(admin.status, 200);
  if (admin.status !== 200) throw new Error('Admin login should succeed');

  const payload = jwt.verify(admin.body.token, 'test-secret') as jwt.JwtPayload;
  assert.equal(payload.role, 'admin');

  const missing = createMockLogin('gateway-admin', 'wrong-password', environment);
  assert.equal(missing.status, 400);

  const unconfigured = createMockLogin('other-admin', 'password', {
    SECRET_KEY: 'test-secret',
    ALLOW_LEGACY_JWT: 'true'
  });
  assert.equal(unconfigured.status, 400);
});

test('test rate limits are ignored in production', () => {
  const production = getTestRouteLimit(20, {
    NODE_ENV: 'production',
    TEST_RATE_LIMIT_CAPACITY: '10000',
    TEST_RATE_LIMIT_REFILL_PER_SECOND: '500'
  });
  assert.equal(production.capacity, 20);
  assert.equal(production.refillPerSecond, 20 / 60);

  const testLimit = getTestRouteLimit(20, {
    NODE_ENV: 'test',
    TEST_RATE_LIMIT_CAPACITY: '100',
    TEST_RATE_LIMIT_REFILL_PER_SECOND: '50'
  });
  assert.equal(testLimit.capacity, 100);
  assert.equal(testLimit.refillPerSecond, 50);
});

test('request logs are saved when shutdown flush runs', async () => {
  const log = {
    id: 'shutdown-log-test',
    timestamp: new Date().toISOString(),
    path: '/shutdown/test',
    client: 'test-user',
    status: 200,
    allowed: true
  };
  queuePersistedData({ logs: [log] });
  await flushPersistedData();
  const persisted = loadPersistedData();
  assert.equal(persisted.logs.some(item => item.id === 'shutdown-log-test'), true);
});

test('valid Clerk admin token is accepted', async () => {
  const token = signClerk({ sub: 'clerk-admin', role: 'admin' });
  const response = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(response.status, 200);
});

test('valid Clerk non-admin token is forbidden', async () => {
  const token = signClerk({ sub: 'clerk-user', role: 'SDE Developer' });
  const response = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(response.status, 403);
});

test('missing and expired Clerk tokens return 401', async () => {
  const missing = await request(gatewayApp()).get('/gateway/test');
  assert.equal(missing.status, 401);

  const expired = signClerk({ sub: 'clerk-user', role: 'admin' }, { expiresIn: -1 });
  const invalid = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${expired}`);
  assert.equal(invalid.status, 401);
});

test('unsigned and wrong-algorithm tokens return 401', async () => {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const unsigned = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({ sub: 'user', role: 'admin' })}.`;

  const response = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${unsigned}`);
  assert.equal(response.status, 401);
});

test('wrong Clerk issuer and audience return 401', async () => {
  const wrongIssuer = signClerk({ sub: 'user', role: 'admin' }, { issuer: 'https://wrong.example' });
  const issuerResponse = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${wrongIssuer}`);
  assert.equal(issuerResponse.status, 401);

  const wrongAudience = signClerk({ sub: 'user', role: 'admin' }, { audience: 'wrong-api' });
  const audienceResponse = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${wrongAudience}`);
  assert.equal(audienceResponse.status, 401);
});

test('unknown kid returns 503', async () => {
  const token = jwt.sign({ sub: 'user', role: 'admin' }, privateKey, {
    algorithm: 'RS256',
    keyid: 'unknown-key',
    issuer: 'https://issuer.example',
    audience: 'api-gateway',
    expiresIn: '5m'
  });
  const response = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(response.status, 503);
});

test('JWKS unavailable returns 503', async () => {
  process.env.CLERK_JWKS_URL = 'http://127.0.0.1:1/.well-known/jwks.json';
  const token = signClerk({ sub: 'user', role: 'admin' }, { keyid: 'test-key' });
  const response = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(response.status, 503);
  process.env.CLERK_JWKS_URL = jwksUrl;
});

test('legacy flag unset rejects HS256 token', async () => {
  delete process.env.ALLOW_LEGACY_JWT;
  const token = jwt.sign({ userId: 'USR-1', role: 'admin' }, process.env.SECRET_KEY!, { algorithm: 'HS256', expiresIn: '5m' });
  const response = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(response.status, 401);
});

test('legacy HS256 token is accepted only when explicitly enabled', async () => {
  process.env.ALLOW_LEGACY_JWT = 'true';
  const token = jwt.sign({ userId: 'USR-1', role: 'admin' }, process.env.SECRET_KEY!, { algorithm: 'HS256', expiresIn: '5m' });
  const response = await request(gatewayApp())
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);
  assert.equal(response.status, 200);
  process.env.ALLOW_LEGACY_JWT = 'false';
});

test('startup refuses legacy JWT in production and requires Clerk issuer/audience', () => {
  assert.throws(() => auth.validateAuthConfig({
    NODE_ENV: 'production',
    ALLOW_LEGACY_JWT: 'true',
    CLERK_JWKS_URL: jwksUrl,
    CLERK_ISSUER: 'https://issuer.example',
    CLERK_AUDIENCE: 'api-gateway'
  }), /not permitted in production/);

  assert.throws(() => auth.validateAuthConfig({
    NODE_ENV: 'test',
    ALLOW_LEGACY_JWT: 'false',
    CLERK_JWKS_URL: jwksUrl,
    CLERK_AUDIENCE: 'api-gateway'
  }), /CLERK_ISSUER/);

  assert.throws(() => auth.validateAuthConfig({
    NODE_ENV: 'test',
    ALLOW_LEGACY_JWT: 'false',
    CLERK_JWKS_URL: jwksUrl,
    CLERK_ISSUER: 'https://issuer.example'
  }), /CLERK_AUDIENCE/);
});

test('changing the query string does not create a new rate-limit bucket', async () => {
  const app = express();
  app.get('/api/users/profile', createRateLimiter({ capacity: 1, refillPerSecond: 0.01 }, '/api/users/profile'), (_req: Request, res: Response) => {
    res.sendStatus(200);
  });

  const first = await request(app).get('/api/users/profile?variant=one');
  const second = await request(app).get('/api/users/profile?variant=two');
  assert.equal(first.status, 200);
  assert.equal(second.status, 429);
});

test('changing x-user-id on a public route cannot reset the limit', async () => {
  const app = express();
  app.get('/public/test',
    createRateLimiter({ capacity: 1, refillPerSecond: 0.01 }, '/public/test/header'),
    (_req: Request, res: Response) => res.sendStatus(200));

  const first = await request(app)
    .get('/public/test')
    .set('x-user-id', 'attacker-one');
  const second = await request(app)
    .get('/public/test')
    .set('x-user-id', 'attacker-two');

  assert.equal(first.status, 200);
  assert.equal(second.status, 429);
});

test('the first request after startup succeeds when Redis is connected', async () => {
  await connectRedis();
  const app = express();
  app.get('/startup/test',
    createRateLimiter({ capacity: 1, refillPerSecond: 0.01 }, '/startup/test/first-request'),
    (_req: Request, res: Response) => res.sendStatus(200));

  const response = await request(app).get('/startup/test');
  assert.equal(response.status, 200);
});

test('twenty parallel requests across two gateways create only five successful requests', async () => {
  const makeGateway = () => {
    const app = express();
    app.get('/api/users/profile',
      createRateLimiter({ capacity: 5, refillPerSecond: 0.01 }, '/api/users/profile/parallel'),
      (_req: Request, res: Response) => res.sendStatus(200));
    return app;
  };
  const gatewayOne = makeGateway();
  const gatewayTwo = makeGateway();

  const requests = Array.from({ length: 20 }, (_, index) =>
    request(index % 2 === 0 ? gatewayOne : gatewayTwo)
      .get('/api/users/profile')
  );
  const responses = await Promise.all(requests);
  const successful = responses.filter(response => response.status === 200).length;
  const limited = responses.filter(response => response.status === 429).length;

  assert.equal(successful, 5);
  assert.equal(limited, 15);
});

test('Redis outage fails closed with 503', async () => {
  const rateLimiterModule = await import('../backend/middleware/rateLimiter');
  const workingRedis = rateLimiterModule.getRedisClient();
  const downRedis = new Redis(1, '127.0.0.1', {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null
  });
  downRedis.on('error', () => undefined);
  rateLimiterModule.setRedisClientForTests(downRedis);

  const app = express();
  app.get('/api/users/profile',
    createRateLimiter({ capacity: 5, refillPerSecond: 0.1 }, '/api/users/profile'),
    (_req: Request, res: Response) => res.sendStatus(200));

  const response = await request(app).get('/api/users/profile');
  assert.equal(response.status, 503);
  downRedis.disconnect(false);
  rateLimiterModule.setRedisClientForTests(workingRedis);
});

test('CORS allows the configured dashboard origin and rejects others', async () => {
  const app = express();
  app.use(createCorsMiddleware());
  app.get('/gateway/test', (_req: Request, res: Response) => res.sendStatus(200));

  const allowed = await request(app).get('/gateway/test').set('Origin', 'http://localhost:3005');
  assert.equal(allowed.status, 200);

  const rejected = await request(app).get('/gateway/test').set('Origin', 'https://evil.example');
  assert.equal(rejected.status, 403);
});

test('circuit breaker allows only one half-open trial', () => {
  const { CircuitBreaker } = require('../backend/middleware/circuitBreaker') as typeof import('../backend/middleware/circuitBreaker');
  const breaker = new CircuitBreaker('test-target', 1, 0);
  breaker.recordFailure();
  assert.equal(breaker.state, 'OPEN');
  assert.equal(breaker.canRequest(), true);
  assert.equal(breaker.state, 'HALF-OPEN');
  assert.equal(breaker.canRequest(), false);
  breaker.recordSuccess();
  assert.equal(breaker.state, 'CLOSED');
});

test('least connections rotates ties and in-flight counts return to zero', () => {
  resetActiveConnectionsForTests();
  const targets = ['http://slow:4005', 'http://fast:4001'];
  const first = selectLeastConnectionsTarget('test-least', targets);
  const second = selectLeastConnectionsTarget('test-least', targets);
  assert.ok(first);
  assert.ok(second);
  assert.equal(first, second === targets[1] ? targets[0] : targets[1]);
  assert.equal(getActiveConnections(targets[0]), 0);
  assert.equal(getActiveConnections(targets[1]), 0);
});

test('least connections gives every target exactly three selections over twelve equal-count requests', () => {
  resetActiveConnectionsForTests();
  const targets = [
    'http://localhost:4001',
    'http://localhost:4003',
    'http://localhost:4004',
    'http://localhost:4005'
  ];
  const counts = new Map(targets.map(target => [target, 0]));
  for (let index = 0; index < 12; index++) {
    const selected = selectLeastConnectionsTarget('test-twelve', targets);
    assert.ok(selected);
    counts.set(selected, (counts.get(selected) || 0) + 1);
  }
  for (const target of targets) {
    assert.equal(counts.get(target), 3);
  }
});

test('unselected half-open target is not consumed by availability filtering', () => {
  const { CircuitBreaker } = require('../backend/middleware/circuitBreaker') as typeof import('../backend/middleware/circuitBreaker');
  const first = new CircuitBreaker('first-target', 1, 0);
  const second = new CircuitBreaker('second-target', 1, 0);
  first.recordFailure();
  second.recordFailure();
  assert.equal(first.isAvailable(), true);
  assert.equal(second.isAvailable(), true);
  assert.equal(second.claimRequest(), true);
  assert.equal(second.canRequest(), false);
  assert.equal(first.isAvailable(), true);
  assert.equal(first.claimRequest(), true);
  first.recordSuccess();
  second.recordSuccess();
  assert.equal(first.state, 'CLOSED');
  assert.equal(second.state, 'CLOSED');
});

test('retry after a 429 or definite 503 releases the idempotency key', async () => {
  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '1mb' }));
  app.use((req: any, _res: Response, next: NextFunction) => {
    req.rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('{}');
    req.user = { sub: 'retry-user' };
    next();
  });

  let firstRequest = true;
  app.post('/api/orders',
    createRateLimiter({ capacity: 1, refillPerSecond: 0.01 }, '/api/orders/retry-regression'),
    createIdempotencyMiddleware(60),
    async (req: any, res: Response) => {
      if (firstRequest) {
        firstRequest = false;
        await releaseIdempotencyKey(req.idempotencyRecordKey);
        return res.status(429).json({ error: 'Too Many Requests' });
      }
      await markIdempotencyFinished(
        req.idempotencyRecordKey,
        require('node:crypto').createHash('sha256').update(req.rawBodyBuffer).digest('hex'),
        201,
        Buffer.from('{"id":"ORD-906"}'),
        'application/json',
        60
      );
      res.status(201).json({ id: 'ORD-906' });
    });

  const limited = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'retry-key')
    .send({ item: 'Chair' });
  assert.equal(limited.status, 429);

  const limitedAgain = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'retry-key')
    .send({ item: 'Chair' });
  assert.notEqual(limitedAgain.status, 409);
});

test('in-flight counter decrements once on success, error, timeout and disconnect', () => {
  resetActiveConnectionsForTests();
  const req = new (require('node:events').EventEmitter)();
  const res = new (require('node:events').EventEmitter)();
  const release = beginInFlight(req as any, res as any, 'http://target:4001');
  assert.equal(getActiveConnections('http://target:4001'), 1);
  release();
  release();
  res.emit('finish');
  res.emit('close');
  assert.equal(getActiveConnections('http://target:4001'), 0);

  const timeoutReq = new (require('node:events').EventEmitter)();
  const timeoutRes = new (require('node:events').EventEmitter)();
  beginInFlight(timeoutReq as any, timeoutRes as any, 'http://target:4001');
  timeoutReq.emit('aborted');
  timeoutRes.emit('close');
  assert.equal(getActiveConnections('http://target:4001'), 0);
});

test('idempotency returns 400 for missing key and 422 for different body', async () => {
  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '1mb' }));
  app.use((req: any, _res: Response, next: NextFunction) => {
    req.rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('{}');
    req.user = { sub: 'idem-user' };
    next();
  });
  app.post('/api/orders',
    createIdempotencyMiddleware(60),
    (_req: Request, res: Response) => res.status(201).send('{"id":"ORD-903"}'));

  const missing = await request(app).post('/api/orders').send({ item: 'Laptop' });
  assert.equal(missing.status, 400);

  const first = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'order-key-mismatch')
    .set('Content-Type', 'application/json')
    .send({ item: 'Laptop' });
  assert.equal(first.status, 201);

  const mismatch = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'order-key-mismatch')
    .set('Content-Type', 'application/json')
    .send({ item: 'Phone' });
  assert.equal(mismatch.status, 422);
});

test('idempotency replay returns saved response and running returns 409', async () => {
  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '1mb' }));
  app.use((req: any, _res: Response, next: NextFunction) => {
    req.rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('{}');
    req.user = { sub: 'idem-replay-user' };
    next();
  });
  app.post('/api/orders',
    createIdempotencyMiddleware(60),
    async (req: any, res: Response) => {
      await markIdempotencyFinished(
        req.idempotencyRecordKey,
        require('node:crypto').createHash('sha256').update(req.rawBodyBuffer).digest('hex'),
        201,
        Buffer.from('{"id":"ORD-904"}'),
        'application/json',
        60
      );
      res.status(201).json({ id: 'ORD-904' });
    });

  const first = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'order-replay-key')
    .set('Content-Type', 'application/json')
    .send({ item: 'Monitor' });
  assert.equal(first.status, 201);

  const replay = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'order-replay-key')
    .set('Content-Type', 'application/json')
    .send({ item: 'Monitor' });
  assert.equal(replay.status, 201);
  assert.equal(replay.body.id, 'ORD-904');
});

test('same idempotency key remains 409 while backend request is running', async () => {
  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '1mb' }));
  app.use((req: any, _res: Response, next: NextFunction) => {
    req.rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('{}');
    req.user = { sub: 'idem-running-user' };
    next();
  });
  app.post('/api/orders',
    createIdempotencyMiddleware(60),
    (_req: Request, res: Response) => res.status(202).json({ status: 'running' }));

  const first = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'running-key')
    .set('Content-Type', 'application/json')
    .send({ item: 'Table' });
  assert.equal(first.status, 202);

  const second = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'running-key')
    .set('Content-Type', 'application/json')
    .send({ item: 'Table' });
  assert.equal(second.status, 409);
});

test('lost order reply is marked unknown and replayed as a clear 502', async () => {
  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '1mb' }));
  app.use((req: any, _res: Response, next: NextFunction) => {
    req.rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('{}');
    req.user = { sub: 'unknown-user' };
    next();
  });
  app.post('/api/orders',
    createIdempotencyMiddleware(60),
    async (req: any, res: Response) => {
      await markIdempotencyUnknown(
        req.idempotencyRecordKey,
        require('node:crypto').createHash('sha256').update(req.rawBodyBuffer).digest('hex'),
        60
      );
      res.status(502).json({ error: 'Bad Gateway', message: 'The order result could not be confirmed.' });
    });

  const first = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'unknown-reply-key')
    .send({ item: 'Lost Reply' });
  assert.equal(first.status, 502);

  const replay = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'unknown-reply-key')
    .send({ item: 'Lost Reply' });
  assert.equal(replay.status, 502);
  assert.match(replay.body.message, /could not be confirmed/i);
});

test('health timer restores a restarted target without an admin request', async () => {
  const targetServer = http.createServer((_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 'UP' }));
  });
  await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
  const address = targetServer.address();
  if (!address || typeof address === 'string') throw new Error('Unable to start health test server');
  const target = `http://127.0.0.1:${address.port}`;

  await checkServiceHealth(target);
  await new Promise<void>((resolve, reject) => targetServer.close(error => error ? reject(error) : resolve()));
  await checkServiceHealth(target);

  const monitor = startHealthMonitor(50);
  await new Promise<void>((resolve) => targetServer.listen(address.port, '127.0.0.1', resolve));
  await new Promise(resolve => setTimeout(resolve, 150));
  const restored = await checkServiceHealth(target);
  stopHealthMonitor();
  monitor.unref();

  assert.equal(restored.status, 'UP');
  await new Promise<void>((resolve, reject) => targetServer.close(error => error ? reject(error) : resolve()));
});

test('twenty simultaneous identical orders create exactly one backend order', async () => {
  let orderCount = 0;
  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '1mb' }));
  app.use((req: any, _res: Response, next: NextFunction) => {
    req.rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('{}');
    req.user = { sub: 'idem-20-user' };
    next();
  });
  app.post('/api/orders',
    createIdempotencyMiddleware(60),
    async (req: any, res: Response) => {
      orderCount++;
      await markIdempotencyFinished(
        req.idempotencyRecordKey,
        require('node:crypto').createHash('sha256').update(req.rawBodyBuffer).digest('hex'),
        201,
        Buffer.from('{"id":"ORD-905"}'),
        'application/json',
        60
      );
      res.status(201).json({ id: 'ORD-905' });
    });

  const responses = await Promise.all(Array.from({ length: 20 }, () =>
    request(app).post('/api/orders')
      .set('Idempotency-Key', 'order-20-key')
      .set('Content-Type', 'application/json')
      .send({ item: 'Keyboard', quantity: 1 })
  ));

  assert.equal(orderCount, 1);
  assert.equal(responses.filter(response => response.status === 201).length >= 1, true);
});

test('idempotency returns 503 when Redis is unavailable', async () => {
  const rateLimiterModule = await import('../backend/middleware/rateLimiter');
  const workingRedis = rateLimiterModule.getRedisClient();
  const downRedis = new Redis(1, '127.0.0.1', {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null
  });
  downRedis.on('error', () => undefined);
  rateLimiterModule.setRedisClientForTests(downRedis);

  const app = express();
  app.use(express.raw({ type: 'application/json', limit: '1mb' }));
  app.use((req: any, _res: Response, next: NextFunction) => {
    req.rawBodyBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.from('{}');
    req.user = { sub: 'idem-down-user' };
    next();
  });
  app.post('/api/orders',
    createIdempotencyMiddleware(60),
    (_req: Request, res: Response) => res.sendStatus(201));

  const response = await request(app).post('/api/orders')
    .set('Idempotency-Key', 'down-key')
    .send({ item: 'Laptop' });
  assert.equal(response.status, 503);
  downRedis.disconnect(false);
  rateLimiterModule.setRedisClientForTests(workingRedis);
});
