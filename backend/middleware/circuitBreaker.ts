// backend/middleware/circuitBreaker.ts

export type CircuitBreakerState = 'CLOSED' | 'OPEN' | 'HALF-OPEN';

export interface CircuitBreakerStatus {
  target: string;
  state: CircuitBreakerState;
  failures: number;
}

export class CircuitBreaker {
  name: string;
  failureThreshold: number;
  resetTimeoutMs: number;
  state: CircuitBreakerState;
  failureCount: number;
  lastStateChange: number;
  halfOpenTrialInFlight: boolean;

  constructor(name: string, failureThreshold = 3, resetTimeoutMs = 10000) {
    this.name = name;
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.state = 'CLOSED';
    this.failureCount = 0;
    this.lastStateChange = Date.now();
    this.halfOpenTrialInFlight = false;
  }

  canRequest(): boolean {
    return this.claimRequest();
  }

  isAvailable(): boolean {
    if (this.state === 'CLOSED') return true;
    if (this.state === 'HALF-OPEN') return !this.halfOpenTrialInFlight;
    if (this.state === 'OPEN') {
      return Date.now() - this.lastStateChange >= this.resetTimeoutMs;
    }
    return false;
  }

  claimRequest(): boolean {
    const now = Date.now();
    if (this.state === 'OPEN') {
      if (now - this.lastStateChange >= this.resetTimeoutMs) {
        this.state = 'HALF-OPEN';
        this.lastStateChange = now;
        this.halfOpenTrialInFlight = true;
        return true;
      }
      return false;
    }
    if (this.state === 'HALF-OPEN') {
      if (this.halfOpenTrialInFlight) return false;
      this.halfOpenTrialInFlight = true;
      return true;
    }
    return true;
  }

  recordSuccess(): void {
    this.failureCount = 0;
    if (this.state === 'HALF-OPEN') {
      this.state = 'CLOSED';
      this.halfOpenTrialInFlight = false;
    }
  }

  recordFailure(): void {
    if (this.state === 'HALF-OPEN') {
      this.state = 'OPEN';
      this.lastStateChange = Date.now();
      this.halfOpenTrialInFlight = false;
      return;
    }
    this.failureCount++;
    if (this.failureCount >= this.failureThreshold) {
      this.state = 'OPEN';
      this.lastStateChange = Date.now();
    }
  }
}

const breakers = new Map<string, CircuitBreaker>();

export function getCircuitBreaker(targetUrl: string): CircuitBreaker {
  if (!breakers.has(targetUrl)) {
    breakers.set(targetUrl, new CircuitBreaker(targetUrl));
  }
  return breakers.get(targetUrl)!;
}

export function getAllBreakersStatus(): CircuitBreakerStatus[] {
  const result: CircuitBreakerStatus[] = [];
  breakers.forEach((breaker, key) => {
    result.push({
      target: key,
      state: breaker.state,
      failures: breaker.failureCount
    });
  });
  return result;
}
