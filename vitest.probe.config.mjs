import { defineConfig } from 'vitest/config';
export default defineConfig({
  root: '/app',
  test: { environment: 'node', globals: true, include: ['/tmp/probe.test.js'] },
  resolve: { alias: { '@': '/app/src' } },
});
