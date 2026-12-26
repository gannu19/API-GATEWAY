import { Request, Response, NextFunction } from 'express';
import crypto from 'node:crypto';
import { getRedisClient } from './rateLimiter';

const claimScript = `
local existing = redis.call('GET', KEYS[1])
if existing then
  local record = cjson.decode(existing)
  if record.bodyHash ~= ARGV[1] then
    return {422, 0, existing}
  end
  if record.status == 'finished' then
    return {200, 0, existing}
  end
  if record.status == 'unknown' then
    return {502, 0, existing}
  end
  return {409, 0, existing}
end
local record = cjson.encode({bodyHash=ARGV[1], status='running'})
redis.call('SET', KEYS[1], record, 'EX', ARGV[2], 'NX')
return {202, 1, record}
`;

export interface IdempotencyRequest extends Request {
  idempotencyKey?: string;
  idempotencyRecordKey?: string;
  rawBodyBuffer?: Buffer;
  user?: {
    sub?: string;
    userId?: string;
  };
}

export function bodyHash(body: Buffer): string {
  return crypto.createHash('sha256').update(body).digest('hex');
}

export function createIdempotencyMiddleware(ttlSeconds = 86400) {
  return async function (req: IdempotencyRequest, res: Response, next: NextFunction) {
    const header = req.headers['idempotency-key'];
    const idempotencyKey = typeof header === 'string' ? header.trim() : '';
    if (!idempotencyKey) {
      return res.status(400).json({
        error: 'Bad Request',
        message: 'Idempotency-Key header is required.'
      });
    }

    const rawBody = req.rawBodyBuffer || (Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body ? JSON.stringify(req.body) : ''));
    req.rawBodyBuffer = rawBody;
    const hash = bodyHash(rawBody);
    const verifiedUserId = req.user?.sub || req.user?.userId;
    const userId = verifiedUserId ? String(verifiedUserId) : req.ip || 'unknown';
    const route = req.route?.path || '/api/orders';
    const recordKey = `idempotency:${encodeURIComponent(userId)}:${req.method}:${route}:${encodeURIComponent(idempotencyKey)}`;

    let result: number[] | string[];
    try {
      result = await getRedisClient().eval(
        claimScript,
        1,
        recordKey,
        hash,
        String(ttlSeconds)
      ) as number[] | string[];
    } catch {
      return res.status(503).json({
        error: 'Service Unavailable',
        message: 'Redis is unavailable; idempotency cannot be enforced.'
      });
    }

    const status = Number(result[0]);
    if (status === 422) {
      return res.status(422).json({
        error: 'Unprocessable Entity',
        message: 'Idempotency-Key was already used with a different request body.'
      });
    }
    if (status === 409) {
      return res.status(409).json({
        error: 'Conflict',
        message: 'The request with this Idempotency-Key is still running.'
      });
    }
    if (status === 502) {
      return res.status(502).json({
        error: 'Bad Gateway',
        message: 'The order result could not be confirmed. Do not retry automatically; verify the order separately.'
      });
    }
    if (status === 200) {
      const record = typeof result[2] === 'string' ? JSON.parse(result[2]) : null;
      if (record?.statusCode) {
        res.status(Number(record.statusCode));
        res.setHeader('Content-Type', record.contentType || 'application/json');
        return res.send(record.body || '');
      }
    }

    req.idempotencyKey = idempotencyKey;
    req.idempotencyRecordKey = recordKey;
    next();
  };
}

export async function markIdempotencyFinished(recordKey: string, bodyHashValue: string, statusCode: number, body: Buffer, contentType: string, ttlSeconds = 86400): Promise<void> {
  const record = JSON.stringify({
    bodyHash: bodyHashValue,
    status: 'finished',
    statusCode,
    contentType,
    body: body.toString('utf8')
  });
  await getRedisClient().set(recordKey, record, 'EX', ttlSeconds);
}

export async function releaseIdempotencyKey(recordKey: string): Promise<void> {
  await getRedisClient().del(recordKey);
}

export async function markIdempotencyUnknown(recordKey: string, bodyHashValue: string, ttlSeconds = 86400): Promise<void> {
  const record = JSON.stringify({
    bodyHash: bodyHashValue,
    status: 'unknown'
  });
  await getRedisClient().set(recordKey, record, 'EX', ttlSeconds);
}
