import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';
import jwt from 'jsonwebtoken';
import { authenticateToken, requireAdminRole, SECRET_KEY } from '../backend/middleware/auth';
import { createCorsMiddleware } from '../backend/server';

test('legacy HMAC JWT is verified and missing admin role is rejected', async () => {
  process.env.ALLOW_LEGACY_JWT = 'true';
  const token = jwt.sign({ userId: 'USR-101', role: 'SDE Developer' }, SECRET_KEY, { expiresIn: '5m' });

  const app = express();
  app.get('/gateway/test', authenticateToken, requireAdminRole, (_req, res) => res.sendStatus(200));

  const response = await request(app)
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);

  assert.equal(response.status, 403);
  assert.equal(response.body.error, 'Forbidden');
});

test('admin legacy HMAC JWT is accepted by the gateway guard', async () => {
  process.env.ALLOW_LEGACY_JWT = 'true';
  const token = jwt.sign({ userId: 'ADMIN-1', role: 'admin' }, SECRET_KEY, { expiresIn: '5m' });

  const app = express();
  app.get('/gateway/test', authenticateToken, requireAdminRole, (_req, res) => res.sendStatus(200));

  const response = await request(app)
    .get('/gateway/test')
    .set('Authorization', `Bearer ${token}`);

  assert.equal(response.status, 200);
});

test('CORS allows the configured dashboard origin and rejects other origins', async () => {
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3005';
  const app = express();
  app.use(createCorsMiddleware());
  app.get('/gateway/test', (_req, res) => res.sendStatus(200));

  const allowed = await request(app)
    .get('/gateway/test')
    .set('Origin', 'http://localhost:3005');
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers['access-control-allow-origin'], 'http://localhost:3005');

  const rejected = await request(app)
    .get('/gateway/test')
    .set('Origin', 'https://evil.example');
  assert.equal(rejected.status, 403);
});

test('CORS preflight returns 204 for an allowed origin', async () => {
  process.env.CORS_ALLOWED_ORIGINS = 'http://localhost:3005';
  const app = express();
  app.use(createCorsMiddleware());

  const response = await request(app)
    .options('/gateway/test')
    .set('Origin', 'http://localhost:3005')
    .set('Access-Control-Request-Method', 'POST');

  assert.equal(response.status, 204);
  assert.match(response.headers['access-control-allow-headers'], /Authorization/);
});
