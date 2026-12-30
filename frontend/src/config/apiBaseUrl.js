const DEFAULT_DEVELOPMENT_API_BASE_URL = 'http://localhost:5000';

const LOCAL_HOST_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/i;

export function normalizeApiBaseUrl(rawValue) {
  if (rawValue === undefined || rawValue === null) return '';
  return String(rawValue).trim().replace(/\/+$/, '');
}

export function resolveApiBaseUrl({
  env = typeof import.meta.env === 'object' ? import.meta.env : undefined,
  isProduction = typeof import.meta.env === 'object' ? Boolean(import.meta.env.PROD) : false,
} = {}) {
  const configured = env?.VITE_API_URL;

  if (
    configured === undefined ||
    configured === null ||
    String(configured).trim() === ''
  ) {
    if (isProduction) {
      throw new Error(
        'VITE_API_URL is not set for this production build. ' +
          'Set VITE_API_URL=https://wifi-automation-backend.onrender.com ' +
          'during the frontend build (Render environment variable or render.yaml).',
      );
    }
    return DEFAULT_DEVELOPMENT_API_BASE_URL;
  }

  const normalized = normalizeApiBaseUrl(configured);

  if (isProduction && LOCAL_HOST_PATTERN.test(normalized)) {
    throw new Error(
      'VITE_API_URL must point to the deployed backend in production, ' +
        'not to localhost. Use ' +
        'https://wifi-automation-backend.onrender.com.',
    );
  }

  return normalized;
}