import test from 'node:test';
import assert from 'node:assert/strict';
import { API_BASE_URL, buildApiUrl, apiFetch, apiCall } from './api.js';

test('API_BASE_URL defaults to localhost backend in non-production', () => {
  assert.equal(API_BASE_URL, 'http://localhost:5000');
});

test('buildApiUrl normalizes leading slashes and preserves query strings', () => {
  assert.equal(
    buildApiUrl('/api/packages?ownerId=abc&status=launched'),
    `${API_BASE_URL}/api/packages?ownerId=abc&status=launched`,
  );
  assert.equal(buildApiUrl('api/packages'), `${API_BASE_URL}/api/packages`);
  assert.equal(buildApiUrl(undefined), API_BASE_URL);
});

test('apiFetch preserves method, headers, query strings and body', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, options) => {
    captured = { url, options };
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const result = await apiFetch('/api/pay/mtn?referrer=web', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer some-token',
      },
      body: JSON.stringify({ phone: '+256700000000', amount: 1000 }),
    });

    assert.ok(result instanceof Response);
    assert.equal(
      captured.url,
      `${API_BASE_URL}/api/pay/mtn?referrer=web`,
    );
    assert.equal(captured.options.method, 'POST');
    assert.equal(captured.options.headers['Authorization'], 'Bearer some-token');
    assert.equal(captured.options.headers['Content-Type'], 'application/json');
    assert.equal(captured.options.body, JSON.stringify({ phone: '+256700000000', amount: 1000 }));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('apiCall parses JSON and preserves the target URL', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.equal(url, `${API_BASE_URL}/api/health`);
    return new Response(JSON.stringify({ status: 'OK' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  try {
    const data = await apiCall('/api/health');
    assert.deepEqual(data, { status: 'OK' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
