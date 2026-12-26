  // backend/server.ts
  import 'dotenv/config';
  import express, { Request, Response, NextFunction } from 'express';
  import proxy from 'express-http-proxy';
  import routes, { updateRouteConfig, getTargets } from './config/routes';
  import { authenticateToken, requireAdminRole, validateAuthConfig } from './middleware/auth';
  import { closeRedisClient, connectRedis, createRateLimiter, getRequestLogs, attachServedByToLatestLog } from './middleware/rateLimiter';
  import { getCircuitBreaker, getAllBreakersStatus } from './middleware/circuitBreaker';
  import { loadPersistedData, savePersistedData } from './db/persistence';
  import { bodyHash, createIdempotencyMiddleware, markIdempotencyFinished, markIdempotencyUnknown, releaseIdempotencyKey, IdempotencyRequest } from './middleware/idempotency';
  import { flushPersistedData } from './db/persistence';
  import { markStage, nowMs, recordRequestTiming, getStageTimingMetrics, TimedRequest } from './metrics/timing';

  export const app = express();
  const PORT = process.env.GATEWAY_PORT ? parseInt(process.env.GATEWAY_PORT, 10) : 3000;

  // Load persisted configuration overrides on startup
  const persisted = loadPersistedData();
  if (persisted.routeConfigs) {
    Object.entries(persisted.routeConfigs).forEach(([path, cfg]) => {
      if (cfg.max !== undefined || cfg.authRequired !== undefined) {
        updateRouteConfig(path, cfg.max || 0, cfg.authRequired);
      }
    });
  }

  const lbStrategy = (process.env.LB_STRATEGY || 'least-connections').toLowerCase();
  const roundRobinIndices: Record<string, number> = {};
  const rotationIndices: Record<string, number> = {};
  const activeConnections = new Map<string, number>();
  const healthStatus = new Map<string, boolean>();
  routes.forEach(r => {
    roundRobinIndices[r.id] = 0;
    rotationIndices[r.id] = 0;
    getTargets(r).forEach(target => {
      activeConnections.set(target, 0);
      healthStatus.set(target, true);
    });
  });

  export function getActiveConnections(target: string): number {
    return activeConnections.get(target) || 0;
  }

  export function getActiveConnectionsMetrics(): Record<string, number> {
    return Object.fromEntries(Array.from(activeConnections.entries()));
  }

  export function resetActiveConnectionsForTests(): void {
    activeConnections.forEach((_count, target) => activeConnections.set(target, 0));
  }

  export function beginInFlight(req: Request, res: Response, target: string): () => void {
    activeConnections.set(target, getActiveConnections(target) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      activeConnections.set(target, Math.max(0, getActiveConnections(target) - 1));
    };
    req.once('aborted', release);
    res.once('finish', () => {
      recordRequestTiming(req as TimedRequest);
      release();
    });
    res.once('close', release);
    return release;
  }

  export function selectLeastConnectionsTarget(routeId: string, targets: string[]): string | undefined {
    if (targets.length === 0) return undefined;
    const start = (rotationIndices[routeId] || 0) % targets.length;
    let selected: string | undefined;
    let minimum = Number.POSITIVE_INFINITY;
    let selectedIndex = start;

    for (let offset = 0; offset < targets.length; offset++) {
      const index = (start + offset) % targets.length;
      const target = targets[index];
      if (healthStatus.get(target) === false) continue;
      const breaker = getCircuitBreaker(target);
      if (!breaker.isAvailable()) continue;
      const count = getActiveConnections(target);
      if (count < minimum) {
        minimum = count;
        selected = target;
        selectedIndex = index;
      }
    }

    if (!selected) return undefined;
    const breaker = getCircuitBreaker(selected);
    if (!breaker.claimRequest()) return undefined;
    rotationIndices[routeId] = (selectedIndex + 1) % targets.length;
    return selected;
  }

  export function selectRouteTarget(routeId: string, targets: string[]): string | undefined {
    if (lbStrategy === 'round-robin') {
      const start = (roundRobinIndices[routeId] || 0) % targets.length;
      for (let offset = 0; offset < targets.length; offset++) {
        const index = (start + offset) % targets.length;
        const target = targets[index];
        if (healthStatus.get(target) === false) continue;
        const breaker = getCircuitBreaker(target);
        if (!breaker.isAvailable()) continue;
        if (!breaker.claimRequest()) continue;
        roundRobinIndices[routeId] = (index + 1) % targets.length;
        return target;
      }
      return undefined;
    }
    return selectLeastConnectionsTarget(routeId, targets);
  }

  export async function checkServiceHealth(target: string) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), parseInt(process.env.HEALTH_CHECK_TIMEOUT_MS || '3000', 10));
      const response = await fetch(`${target}/health`, {
        method: 'GET',
        headers: { 'Accept': 'application/json' },
        signal: controller.signal
      });
      clearTimeout(timeout);
      const body = await response.json();
      healthStatus.set(target, response.ok);
      return {
        target,
        status: response.ok ? 'UP' : 'DOWN',
        statusCode: response.status,
        details: body
      };
    } catch (error) {
      healthStatus.set(target, false);
      return {
        target,
        status: 'DOWN',
        statusCode: 0,
        details: { error: 'Unable to reach downstream service' }
      };
    }
  }

  let healthMonitor: NodeJS.Timeout | undefined;

  export function startHealthMonitor(intervalMs = parseInt(process.env.HEALTH_CHECK_INTERVAL_MS || '5000', 10)): NodeJS.Timeout {
    stopHealthMonitor();
    const runChecks = () => {
      const targets = Array.from(new Set(routes.flatMap(route => getTargets(route))));
      void Promise.all(targets.map(target => checkServiceHealth(target)));
    };
    runChecks();
    healthMonitor = setInterval(runChecks, intervalMs);
    healthMonitor.unref();
    return healthMonitor;
  }

  export function stopHealthMonitor(): void {
    if (healthMonitor) {
      clearInterval(healthMonitor);
      healthMonitor = undefined;
    }
  }

  const allowedCorsOrigins = (process.env.CORS_ALLOWED_ORIGINS || 'http://localhost:3005')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);

  export function createCorsMiddleware() {
    return (req: Request, res: Response, next: NextFunction) => {
      const origin = req.headers.origin;
      if (origin && !allowedCorsOrigins.includes(origin)) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Origin is not allowed.'
        });
      }
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Credentials', 'true');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key');
      res.setHeader('Access-Control-Expose-Headers', 'X-Served-By, X-Load-Balancer, X-Active-Connections, X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After');
      if (req.method === 'OPTIONS') return res.sendStatus(204);
      next();
    };
  }

  app.use(createCorsMiddleware());
  app.use('/gateway', authenticateToken, requireAdminRole);

  // Gateway Telemetry & Management Endpoints
  app.get('/gateway/metrics', async (req: Request, res: Response) => {
    const allTargets = Array.from(new Set(routes.flatMap(r => getTargets(r))));
    const healthResults = await Promise.all(allTargets.map(target => checkServiceHealth(target)));

    // Calculate instance distribution metrics from logs
    const logs = getRequestLogs();
    const instanceStats: Record<string, number> = {};
    allTargets.forEach(t => { instanceStats[t] = 0; });
    logs.forEach(log => {
      if (log.servedBy && instanceStats[log.servedBy] !== undefined) {
        instanceStats[log.servedBy]++;
      }
    });

    const userRoute = routes.find(r => r.id === 'route-users');
    const userTargets = userRoute ? getTargets(userRoute) : [];
    const currentPointerIndex = userRoute ? (roundRobinIndices[userRoute.id] || 0) % userTargets.length : 0;

    res.json({
      status: 'ONLINE',
      port: PORT,
      stageTimings: getStageTimingMetrics(),
      routes: routes,
      logs: logs,
      circuitBreakers: getAllBreakersStatus(),
      serviceHealth: healthResults,
      loadBalancerStats: {
        strategy: lbStrategy,
        userRouteTargets: userTargets,
        nextTargetIndex: currentPointerIndex,
        nextTarget: userTargets[currentPointerIndex] || '',
        instanceStats: instanceStats,
        activeConnections: getActiveConnectionsMetrics()
      }
    });
  });

  app.post('/gateway/routes/update', express.json(), (req: Request, res: Response) => {
    const { path, max, authRequired } = req.body;
    const success = updateRouteConfig(path, max, authRequired);
    if (success) {
      savePersistedData({
        routeConfigs: {
          [path]: { max, authRequired }
        }
      });
      return res.json({ message: `Successfully updated config for ${path}`, routes });
    }
    return res.status(404).json({ error: 'Route not found' });
  });

  app.post('/gateway/circuit-breaker/reset', express.json(), (req: Request, res: Response) => {
    const { target } = req.body;
    const breaker = getCircuitBreaker(target);
    breaker.recordSuccess();
    breaker.state = 'CLOSED';
    res.json({ message: `Circuit breaker reset for ${target}`, circuitBreakers: getAllBreakersStatus() });
  });

  app.get('/gateway/service-health', async (req: Request, res: Response) => {
    const allTargets = Array.from(new Set(routes.flatMap(r => getTargets(r))));
    const healthResults = await Promise.all(allTargets.map(target => checkServiceHealth(target)));
    res.json({ serviceHealth: healthResults });
  });

  // Configure Gateway Proxy Routes with Round-Robin Load Balancing & Circuit Breaker Isolation
  routes.forEach(route => {
    if (route.id === 'route-orders-create') return;
    const middlewares: any[] = [];

    middlewares.push((req: Request, res: Response, next: NextFunction) => {
      if (route.authRequired) {
        const authStart = nowMs();
        return authenticateToken(req as any, res, () => {
          markStage(req as TimedRequest, 'authMs', nowMs() - authStart);
          next();
        });
      }
      next();
    });

    middlewares.push((req: Request, res: Response, next: NextFunction) => {
      return createRateLimiter(route.rateLimit, route.path)(req as any, res, next);
    });

    app.use(route.path, middlewares, (req: Request, res: Response, next: NextFunction) => {
      const targets = getTargets(route);
      const selectionStart = nowMs();
      const targetUrl = selectRouteTarget(route.id, targets);
      markStage(req as TimedRequest, 'selectionMs', nowMs() - selectionStart);
      if (!targetUrl) {
        return res.status(503).json({
          error: 'Service Unavailable',
          message: `No healthy target is available for ${route.path}.`
        });
      }

      attachServedByToLatestLog(req.originalUrl || req.path, targetUrl);

      const breaker = getCircuitBreaker(targetUrl);
      const releaseConnection = beginInFlight(req, res, targetUrl);

      res.setHeader('X-Served-By', targetUrl);
      res.setHeader('X-Load-Balancer', lbStrategy);
      res.setHeader('X-Active-Connections', getActiveConnections(targetUrl));
      res.setHeader('Access-Control-Expose-Headers', 'X-Served-By, X-Load-Balancer, X-Active-Connections, X-RateLimit-Limit, X-RateLimit-Remaining');
      const proxyStart = nowMs();

      proxy(targetUrl, {
        parseReqBody: false,
        timeout: parseInt(process.env.PROXY_TIMEOUT_MS || '5000', 10),
        proxyReqPathResolver: (req: Request) => req.originalUrl,
        userResDecorator: (proxyRes: any, proxyResData: any) => {
          markStage(req as TimedRequest, 'proxyMs', nowMs() - proxyStart);
          if (proxyRes.statusCode >= 500) {
            breaker.recordFailure();
            healthStatus.set(targetUrl, false);
          } else {
            breaker.recordSuccess();
            healthStatus.set(targetUrl, true);
          }
          releaseConnection();
          return proxyResData;
        },
        proxyErrorHandler: (err: any, res: Response) => {
          breaker.recordFailure();
          healthStatus.set(targetUrl, false);
          releaseConnection();
          res.status(502).json({
            error: 'Bad Gateway',
            message: `Connection failed to downstream microservice target at ${targetUrl}.`
          });
        }
      })(req, res, next);
    });
  });

  app.post('/api/orders',
    authenticateToken,
    express.raw({ type: 'application/json', limit: '1mb' }),
    (req: Request, res: Response, next: NextFunction) => {
      (req as IdempotencyRequest).rawBodyBuffer = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : JSON.stringify(req.body || {}));
      next();
    },
    createRateLimiter(routes.find(route => route.id === 'route-orders-create')?.rateLimit || { capacity: 20, refillPerSecond: 20 / 60 }, '/api/orders'),
    createIdempotencyMiddleware(parseInt(process.env.IDEMPOTENCY_TTL_SECONDS || '86400', 10)),
    (req: Request, res: Response, next: NextFunction) => {
      const idempotencyReq = req as IdempotencyRequest;
      const route = routes.find(item => item.id === 'route-orders-create');
      if (!route) return res.status(500).json({ error: 'Server Error', message: 'Order route is not configured.' });
      const selectionStart = nowMs();
      const targetUrl = selectRouteTarget(route.id, getTargets(route));
      markStage(req as TimedRequest, 'selectionMs', nowMs() - selectionStart);
      if (!targetUrl) {
        if (idempotencyReq.idempotencyRecordKey) {
          void releaseIdempotencyKey(idempotencyReq.idempotencyRecordKey).catch(() => undefined);
        }
        return res.status(503).json({ error: 'Service Unavailable', message: 'No healthy target is available for /api/orders.' });
      }

      const breaker = getCircuitBreaker(targetUrl);
      const releaseConnection = beginInFlight(req, res, targetUrl);
      res.setHeader('X-Served-By', targetUrl);
      res.setHeader('X-Load-Balancer', lbStrategy);
      res.setHeader('X-Active-Connections', getActiveConnections(targetUrl));
      const proxyStart = nowMs();

      proxy(targetUrl, {
        parseReqBody: false,
        timeout: parseInt(process.env.PROXY_TIMEOUT_MS || '5000', 10),
        proxyReqPathResolver: () => '/api/orders',
        proxyReqBodyDecorator: () => idempotencyReq.rawBodyBuffer || Buffer.alloc(0),
        userResDecorator: (proxyRes: any, proxyResData: any) => {
          markStage(req as TimedRequest, 'proxyMs', nowMs() - proxyStart);
          if (proxyRes.statusCode >= 500) {
            breaker.recordFailure();
            healthStatus.set(targetUrl, false);
          } else {
            breaker.recordSuccess();
            healthStatus.set(targetUrl, true);
          }
          releaseConnection();
          if (idempotencyReq.idempotencyRecordKey && idempotencyReq.rawBodyBuffer) {
            void markIdempotencyFinished(
              idempotencyReq.idempotencyRecordKey,
              bodyHash(idempotencyReq.rawBodyBuffer),
              proxyRes.statusCode,
              Buffer.isBuffer(proxyResData) ? proxyResData : Buffer.from(JSON.stringify(proxyResData)),
              proxyRes.headers['content-type'] || 'application/json',
              parseInt(process.env.IDEMPOTENCY_TTL_SECONDS || '86400', 10)
            ).catch(() => undefined);
          }
          return proxyResData;
        },
        proxyErrorHandler: (err: any, proxyResponse: Response) => {
          breaker.recordFailure();
          healthStatus.set(targetUrl, false);
          releaseConnection();
          const definiteNeverReached = err?.code === 'ECONNREFUSED' || err?.code === 'ENOTFOUND';
          if (idempotencyReq.idempotencyRecordKey) {
            if (definiteNeverReached) {
              void releaseIdempotencyKey(idempotencyReq.idempotencyRecordKey).catch(() => undefined);
            } else {
              void markIdempotencyUnknown(
                idempotencyReq.idempotencyRecordKey,
                bodyHash(idempotencyReq.rawBodyBuffer || Buffer.alloc(0)),
                parseInt(process.env.IDEMPOTENCY_TTL_SECONDS || '86400', 10)
              ).catch(() => undefined);
            }
          }
          proxyResponse.status(502).json({
            error: 'Bad Gateway',
            message: 'Order could not be confirmed; the request was not retried automatically.'
          });
        }
      })(req, res, next);
    }
  );

  export async function flushShutdownState(): Promise<void> {
    stopHealthMonitor();
    await flushPersistedData();
    await closeRedisClient();
  }

  export async function startGateway() {
    validateAuthConfig();
    try {
      await connectRedis();
      console.log('Redis connected');
    } catch (error) {
      console.error('Redis unavailable; rate limiting will fail closed:', error instanceof Error ? error.message : 'Unknown Redis error');
    }
    startHealthMonitor();

    const server = app.listen(PORT, () => {
      console.log(`🚀 API Gateway Server running on http://localhost:${PORT}`);
    });
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      await flushShutdownState();
    };
    process.once('SIGTERM', () => {
      void shutdown().finally(() => server.close(() => process.exit(0)));
    });
    process.once('SIGINT', () => {
      void shutdown().finally(() => server.close(() => process.exit(0)));
    });
    server.once('close', () => {
      stopHealthMonitor();
      void flushPersistedData();
    });
    return server;
  }

  if (require.main === module) {
    void startGateway();
  }
