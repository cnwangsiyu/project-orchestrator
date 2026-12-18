import { mock } from 'node:test';

// Functional deliveries use scratch I/O, not the fail-open deadlines. Freeze
// timers and both elapsed clocks; the parent still bounds each subprocess.
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
Object.defineProperty(performance, 'now', { value: () => 0 });
