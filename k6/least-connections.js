import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const gatewayUrl = __ENV.GATEWAY_URL || 'http://localhost:3000';
const token = __ENV.LEGACY_JWT || '';
const expectedStrategy = __ENV.EXPECTED_STRATEGY || '';

const servedBy4001 = new Counter('served_by_4001');
const servedBy4003 = new Counter('served_by_4003');
const servedBy4004 = new Counter('served_by_4004');
const servedBy4005 = new Counter('served_by_4005');
const servedByOther = new Counter('served_by_other');

if (!token) {
  throw new Error('LEGACY_JWT is required; provide a valid local legacy JWT.');
}

export const options = {
  vus: Number(__ENV.VUS || 100),
  duration: __ENV.DURATION || '30s',
  thresholds: {
    http_req_failed: ['rate<0.05']
  }
};

export function setup() {
  if (expectedStrategy) {
    const response = http.get(`${gatewayUrl}/gateway/metrics`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (response.status !== 200) {
      throw new Error(`Cannot verify LB strategy: HTTP ${response.status}`);
    }
    const payload = response.body ? JSON.parse(response.body) : null;
    const strategy = payload?.loadBalancerStats?.strategy;
    if (strategy !== expectedStrategy) {
      throw new Error(`Expected LB_STRATEGY=${expectedStrategy}, gateway reported ${strategy}`);
    }
  }
  return { gatewayUrl };
}

export default function () {
  const headers = { Authorization: `Bearer ${token}` };
  const response = http.get(`${gatewayUrl}/api/users/profile`, { headers });
  const servedBy = response.headers['X-Served-By'] || '';
  if (servedBy.includes(':4001')) servedBy4001.add(1);
  else if (servedBy.includes(':4003')) servedBy4003.add(1);
  else if (servedBy.includes(':4004')) servedBy4004.add(1);
  else if (servedBy.includes(':4005')) servedBy4005.add(1);
  else servedByOther.add(1);
  check(response, {
    'profile returned 200': result => result.status === 200
  });
  sleep(0.05);
}
