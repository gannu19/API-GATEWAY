import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import express, { Request, Response, NextFunction } from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import Redis from 'ioredis';
import { RedisMemoryServer } from 'redis-memory-server';

process.env['NODE_ENV'] = 'test';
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
let jwksUrl = '';
let redisMemory: RedisMemoryServer | undefined;

before(async () => {
  await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
  const address = jwksServer.address();
  if (!address || typeof address === 'string') throw new Error('Unable to start local JWKS server');
  jwksUrl = `http://127.0.0.1:${address.port}/.well-known/jwks.json`;
  process.env.CLERK_JWKS_URL = jwksUrl;

  auth = await import('../backend/middleware/auth');
  createCorsMiddleware = (await import('../backend/server')).createCorsMiddleware;
  const rateLimiterModule = await import('../backend/middleware/rateLimiter');
  createRateLimiter = rateLimiterModule.createRateLimiter;
  connectRedis = rateLimiterModule.connectRedis;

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
  await workingRedis.quit();
  rateLimiterModule.setRedisClientForTests(downRedis);

  const app = express();
  app.get('/api/users/profile',
    createRateLimiter({ capacity: 5, refillPerSecond: 0.1 }, '/api/users/profile'),
    (_req: Request, res: Response) => res.sendStatus(200));

  const response = await request(app).get('/api/users/profile');
  assert.equal(response.status, 503);
  await downRedis.quit().catch(() => undefined);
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
