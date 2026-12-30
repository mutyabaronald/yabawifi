import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveApiBaseUrl, normalizeApiBaseUrl } from './apiBaseUrl.js';

test('resolveApiBaseUrl returns localhost default in development', () => {
  const base = resolveApiBaseUrl({ env: {}, isProduction: false });
  assert.equal(base, 'http://localhost:5000');
});

test('resolveApiBaseUrl honors configured development URL', () => {
  const base = resolveApiBaseUrl({
    env: { VITE_API_URL: 'http://localhost:9000/' },
    isProduction: false,
  });
  assert.equal(base, 'http://localhost:9000');
});

test('resolveApiBaseUrl normalizes trailing slashes in production', () => {
  const base = resolveApiBaseUrl({
    env: { VITE_API_URL: 'https://wifi-automation-backend.onrender.com///' },
    isProduction: true,
  });
  assert.equal(base, 'https://wifi-automation-backend.onrender.com');
});

test('resolveApiBaseUrl fails clearly in production when VITE_API_URL is missing', () => {
  assert.throws(
    () => resolveApiBaseUrl({ env: {}, isProduction: true }),
    /VITE_API_URL is not set/,
  );
});

test('resolveApiBaseUrl fails clearly in production when VITE_API_URL is empty', () => {
  assert.throws(
    () => resolveApiBaseUrl({ env: { VITE_API_URL: '   ' }, isProduction: true }),
    /VITE_API_URL is not set/,
  );
});

test('resolveApiBaseUrl rejects localhost API URLs in production', () => {
  assert.throws(
    () =>
      resolveApiBaseUrl({
        env: { VITE_API_URL: 'http://localhost:5000' },
        isProduction: true,
      }),
    /not to localhost/,
  );
});

test('normalizeApiBaseUrl trims and strips trailing slashes', () => {
  assert.equal(normalizeApiBaseUrl('  http://example.com/api/  '), 'http://example.com/api');
  assert.equal(normalizeApiBaseUrl(undefined), '');
  assert.equal(normalizeApiBaseUrl(null), '');
});
