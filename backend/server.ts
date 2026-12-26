// backend/server.ts
import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import proxy from 'express-http-proxy';
import routes, { updateRouteConfig, getTargets } from './config/routes';
import { authenticateToken, requireAdminRole, validateAuthConfig } from './middleware/auth';
import { connectRedis, createRateLimiter, getRequestLogs, attachServedByToLatestLog } from './middleware/rateLimiter';
import { getCircuitBreaker, getAllBreakersStatus } from './middleware/circuitBreaker';
import { loadPersistedData, savePersistedData } from './db/persistence';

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

// Track round-robin indices per route
const roundRobinIndices: Record<string, number> = {};
routes.forEach(r => { roundRobinIndices[r.id] = 0; });

async function checkServiceHealth(target: string) {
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
    return {
      target,
      status: response.ok ? 'UP' : 'DOWN',
      statusCode: response.status,
      details: body
    };
  } catch (error) {
    return {
      target,
      status: 'DOWN',
      statusCode: 0,
      details: { error: 'Unable to reach downstream service' }
    };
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
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Expose-Headers', 'X-Served-By, X-Load-Balancer, X-RateLimit-Limit, X-RateLimit-Remaining, Retry-After');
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
    routes: routes,
    logs: logs,
    circuitBreakers: getAllBreakersStatus(),
    serviceHealth: healthResults,
    loadBalancerStats: {
      userRouteTargets: userTargets,
      nextTargetIndex: currentPointerIndex,
      nextTarget: userTargets[currentPointerIndex] || '',
      instanceStats: instanceStats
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
  const middlewares: any[] = [];

  middlewares.push((req: Request, res: Response, next: NextFunction) => {
    if (route.authRequired) {
      return authenticateToken(req as any, res, next);
    }
    next();
  });

  middlewares.push((req: Request, res: Response, next: NextFunction) => {
    return createRateLimiter(route.rateLimit, route.path)(req as any, res, next);
  });

  app.use(route.path, middlewares, (req: Request, res: Response, next: NextFunction) => {
    const targets = getTargets(route);
    const currentIndex = (roundRobinIndices[route.id] || 0) % targets.length;
    const targetUrl = targets[currentIndex];
    roundRobinIndices[route.id] = currentIndex + 1;

    attachServedByToLatestLog(req.originalUrl || req.path, targetUrl);

    const breaker = getCircuitBreaker(targetUrl);

    if (!breaker.canRequest()) {
      return res.status(503).json({
        error: 'Service Unavailable',
        message: `Circuit Breaker is OPEN for ${route.path}. Target ${targetUrl} isolated.`
      });
    }

    res.setHeader('X-Served-By', targetUrl);
    res.setHeader('X-Load-Balancer', `Round-Robin (Instance ${currentIndex + 1} of ${targets.length})`);
    res.setHeader('Access-Control-Expose-Headers', 'X-Served-By, X-Load-Balancer, X-RateLimit-Limit, X-RateLimit-Remaining');

    proxy(targetUrl, {
      parseReqBody: false,
      timeout: parseInt(process.env.PROXY_TIMEOUT_MS || '5000', 10),
      proxyReqPathResolver: (req: Request) => req.originalUrl,
      userResDecorator: (proxyRes: any, proxyResData: any) => {
        if (proxyRes.statusCode >= 500) breaker.recordFailure();
        else breaker.recordSuccess();
        return proxyResData;
      },
      proxyErrorHandler: (err: any, res: Response) => {
        breaker.recordFailure();
        res.status(502).json({
          error: 'Bad Gateway',
          message: `Connection failed to downstream microservice target at ${targetUrl}.`
        });
      }
    })(req, res, next);
  });
});

export async function startGateway() {
  validateAuthConfig();
  try {
    await connectRedis();
    console.log('Redis connected');
  } catch (error) {
    console.error('Redis unavailable; rate limiting will fail closed:', error instanceof Error ? error.message : 'Unknown Redis error');
  }

  return app.listen(PORT, () => {
    console.log(`🚀 API Gateway Server running on http://localhost:${PORT}`);
  });
}

if (require.main === module) {
  void startGateway();
}
