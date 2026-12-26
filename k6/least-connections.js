import http from 'k6/http';
import { check, sleep } from 'k6';

const gatewayUrl = __ENV.GATEWAY_URL || 'http://localhost:3000';
const token = __ENV.LEGACY_JWT || '';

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

export default function () {
  const headers = { Authorization: `Bearer ${token}` };
  const response = http.get(`${gatewayUrl}/api/users/profile`, { headers });
  check(response, {
    'profile returned 200': result => result.status === 200
  });
  sleep(0.05);
}
