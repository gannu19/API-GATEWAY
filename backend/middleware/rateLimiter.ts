// backend/middleware/rateLimiter.ts
import { Request, Response, NextFunction } from 'express';
import { RateLimitOptions } from '../config/routes';
import { flushPersistedData, loadPersistedData, queuePersistedData } from '../db/persistence';
import Redis from 'ioredis';
import { markStage, nowMs, TimedRequest } from '../metrics/timing';

export interface RequestLog {
  id: string;
  timestamp: string;
  path: string;
  client: string;
  status: number;
  allowed: boolean;
  servedBy?: string;
}

// Initialize request logs from persistence store
const persisted = loadPersistedData();
const requestLogs: RequestLog[] = persisted.logs || [];

let redisClient: Redis | undefined;

export function getRedisClient(): Redis {
  if (!redisClient) {
    redisClient = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      retryStrategy: times => Math.min(times * 100, 3000)
    });
  }
  return redisClient;
}

export async function connectRedis(): Promise<Redis> {
  const client = getRedisClient();
  if (client.status !== 'ready' && client.status !== 'connecting') {
    await client.connect();
  }
  return client;
}

export function setRedisClientForTests(client: Redis) {
  redisClient = client;
}

export async function closeRedisClient() {
  if (redisClient) {
    if (redisClient.status === 'ready') {
      await redisClient.quit().catch(() => redisClient?.disconnect(false));
    } else {
      redisClient.disconnect(false);
    }
    redisClient = undefined;
  }
}

const consumeTokenBucketScript = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000000 + tonumber(time[2])
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local ttlMs = tonumber(ARGV[3])

local values = redis.call('HMGET', KEYS[1], 'tokens', 'last_refill')
local tokens = tonumber(values[1])
local lastRefill = tonumber(values[2])

if not tokens or not lastRefill then
  tokens = capacity
  lastRefill = now
else
  local elapsed = math.max(0, now - lastRefill) / 1000000
  tokens = math.min(capacity, tokens + (elapsed * refill))
end

local allowed = 0
if tokens >= 1 then
  tokens = tokens - 1
  allowed = 1
end

redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'last_refill', tostring(now))
redis.call('PEXPIRE', KEYS[1], ttlMs)

local remaining = math.floor(tokens)
local retryAfter = 0
if allowed == 0 then
  retryAfter = math.max(1, math.ceil((1 - tokens) / refill))
end

return {allowed, remaining, retryAfter}
`;

export function createRateLimiter(options: RateLimitOptions, routePath?: string) {
  const capacity = options.capacity || 5;
  const refillPerSecond = options.refillPerSecond || capacity / 60;

  return async function (req: Request & { user?: any }, res: Response, next: NextFunction) {
    const fullPath = req.originalUrl || req.path;
    const routeKey = routePath || req.path;
    const verifiedUserId = req.user?.sub || req.user?.userId;
    const clientId = verifiedUserId
      ? String(verifiedUserId)
      : req.ip || '127.0.0.1';
    const key = `ratelimit:${routeKey}:${encodeURIComponent(clientId)}`;

    let result: number[];
    try {
      const redisStart = nowMs();
      result = await getRedisClient().eval(
        consumeTokenBucketScript,
        1,
        key,
        String(capacity),
        String(refillPerSecond),
        '3600000'
      ) as number[];
      markStage(req as TimedRequest, 'redisMs', nowMs() - redisStart);
    } catch {
      res.setHeader('X-RateLimit-Limit', capacity);
      res.setHeader('X-RateLimit-Remaining', 0);
      res.setHeader('Retry-After', 1);

      const unavailableLog: RequestLog = {
        id: Math.random().toString(36).slice(2, 11),
        timestamp: new Date().toLocaleTimeString(),
        path: fullPath,
        client: String(clientId),
        status: 503,
        allowed: false
      };
      requestLogs.unshift(unavailableLog);
      if (requestLogs.length > 100) requestLogs.pop();
      const logStart = nowMs();
      queuePersistedData({ logs: requestLogs.slice(0, 50) });
      markStage(req as TimedRequest, 'logMs', nowMs() - logStart);

      return res.status(503).json({
        error: 'Service Unavailable',
        message: 'Rate limiting is unavailable because Redis is unreachable.'
      });
    }

    const isAllowed = Number(result[0]) === 1;
    const remaining = Number(result[1]);
    const retryAfter = Number(result[2]);
    const newLog: RequestLog = {
      id: Math.random().toString(36).slice(2, 11),
      timestamp: new Date().toLocaleTimeString(),
      path: fullPath,
      client: String(clientId),
      status: isAllowed ? 200 : 429,
      allowed: isAllowed
    };

    requestLogs.unshift(newLog);
    if (requestLogs.length > 100) requestLogs.pop();

    // Async persistence write
    const logStart = nowMs();
    queuePersistedData({ logs: requestLogs.slice(0, 50) });
    markStage(req as TimedRequest, 'logMs', nowMs() - logStart);

    if (!isAllowed) {
      res.setHeader('Retry-After', retryAfter);
      res.setHeader('X-RateLimit-Limit', capacity);
      res.setHeader('X-RateLimit-Remaining', 0);
      res.setHeader('Access-Control-Expose-Headers', 'X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After');

      return res.status(429).json({
        error: 'Too Many Requests',
        message: `Rate limit exceeded on ${fullPath}.`,
        retryAfterSeconds: retryAfter
      });
    }

    res.setHeader('X-RateLimit-Limit', capacity);
    res.setHeader('X-RateLimit-Remaining', remaining);
    res.setHeader('Access-Control-Expose-Headers', 'X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After');

    next();
  };
}

export function attachServedByToLatestLog(path: string, targetUrl: string) {
  const matchingLog = requestLogs.find(log => log.path === path && !log.servedBy);
  if (matchingLog) {
    matchingLog.servedBy = targetUrl;
  }
}

export function getRequestLogs(): RequestLog[] {
  return requestLogs;
}
