// backend/config/routes.ts

export interface RateLimitOptions {
  capacity: number;
  refillPerSecond: number;
}

export interface RouteConfig {
  id: string;
  name: string;
  path: string;
  target: string;
  targets?: string[];
  authRequired: boolean;
  rateLimit: RateLimitOptions;
}

const userServiceUrls = [
  process.env.USER_SERVICE_URL_1 || 'http://localhost:4001',
  process.env.USER_SERVICE_URL_2 || 'http://localhost:4003',
  process.env.USER_SERVICE_URL_3 || 'http://localhost:4004',
  process.env.USER_SERVICE_URL_4 || 'http://localhost:4005'
];
const orderServiceUrl = process.env.ORDER_SERVICE_URL || 'http://localhost:4002';
export function getTestRouteLimit(defaultCapacity: number, environment: NodeJS.ProcessEnv = process.env) {
  if (environment.NODE_ENV === 'production') {
    return { capacity: defaultCapacity, refillPerSecond: defaultCapacity / 60 };
  }
  const testCapacity = environment.TEST_RATE_LIMIT_CAPACITY
    ? parseInt(environment.TEST_RATE_LIMIT_CAPACITY, 10)
    : undefined;
  const testRefill = environment.TEST_RATE_LIMIT_REFILL_PER_SECOND
    ? parseFloat(environment.TEST_RATE_LIMIT_REFILL_PER_SECOND)
    : undefined;
  const capacity = testCapacity && testCapacity > 0 ? testCapacity : defaultCapacity;
  const refill = testRefill && testRefill > 0
    ? testRefill
    : capacity / 60;
  return { capacity, refillPerSecond: refill };
}

const routeLimit = (defaultCapacity: number) =>
  getTestRouteLimit(defaultCapacity, process.env);

const routes: RouteConfig[] = [
  {
    id: 'route-orders-create',
    name: 'Create Order',
    path: '/api/orders',
    target: orderServiceUrl,
    targets: [orderServiceUrl],
    authRequired: true,
    rateLimit: routeLimit(20)
  },
  {
    id: 'route-users',
    name: 'User Microservice Profile (4 Replicas)',
    path: '/api/users/profile',
    target: userServiceUrls[0],
    targets: userServiceUrls,
    authRequired: true,
    rateLimit: routeLimit(20)
  },
  {
    id: 'route-orders',
    name: 'Order Microservice List',
    path: '/api/orders/my-orders',
    target: orderServiceUrl,
    targets: [orderServiceUrl],
    authRequired: true,
    rateLimit: routeLimit(5)
  },
  {
    id: 'route-auth',
    name: 'Authentication Token Endpoint',
    path: '/auth/login',
    target: userServiceUrls[0],
    targets: userServiceUrls,
    authRequired: false,
    rateLimit: routeLimit(20)
  }
];

export function getTargets(route: RouteConfig): string[] {
  if (route.targets && route.targets.length > 0) return route.targets;
  return [route.target];
}

export function updateRouteConfig(id: string, newMax: number, authRequired?: boolean): boolean {
  const route = routes.find(r => r.id === id || r.path === id);
  if (route) {
    if (newMax > 0) {
      route.rateLimit.capacity = newMax;
      route.rateLimit.refillPerSecond = newMax / 60;
    }
    if (authRequired !== undefined) route.authRequired = authRequired;
    return true;
  }
  return false;
}

export default routes;
