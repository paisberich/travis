/* ============================================================
   TRAVIS SCOTT — TRYN API client (api-client.js)

   The home page's ON/OFF control talks to the TRYN backend through
   this module. Everything here is same-origin and additive: the page
   keeps working with mock data when the backend is unreachable.

   SECURITY
   - The operator credential is NEVER stored in this file, in a global,
     in localStorage/sessionStorage or in a cookie we write. The
     operator types it into the form; it is sent once in a request body
     and discarded.
   - The browser only ever holds the server's opaque, HttpOnly session
     cookie plus the CSRF value the server hands back, which lives in a
     module-private variable and is never persisted.
   - The server is the only authority: this client cannot change the
     system state by itself, and hiding or showing a control is never
     authorization.

   The module loads in a browser (window.TS_API) and in Node
   (module.exports), so its pure state machine is unit-testable.
============================================================ */
(function (global) {
  'use strict';

  const CSRF_HEADER = 'x-tryn-csrf';
  const MODES = ['ON', 'OFF'];

  // Same origin by default; a host page may override before this script loads.
  const API_BASE = '';

  let csrfToken = null; // memory only, cleared on sign-out or an expiry signal
  let fetchImpl = typeof fetch === 'function' ? fetch : null;

  function baseUrl() {
    const configured = global && typeof global.TS_API_BASE === 'string' ? global.TS_API_BASE.trim() : '';
    return (configured || API_BASE).replace(/\/+$/, '');
  }

  function resolveFetch() {
    if (fetchImpl) return fetchImpl;
    return typeof fetch === 'function' ? fetch : null;
  }

  /** Test seam: lets a caller supply an alternative fetch implementation. */
  function setFetchImpl(implementation) {
    fetchImpl = typeof implementation === 'function' ? implementation : null;
  }

  function getCsrfToken() {
    return csrfToken;
  }

  function clearAuth() {
    csrfToken = null;
  }

  function errorCodeFor(status, data) {
    if (data && typeof data.error === 'string' && data.error) return data.error;
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'invalid_csrf';
    if (status === 404) return 'not_found';
    if (status === 429) return 'too_many_attempts';
    if (status === 503) return 'control_disabled';
    return 'http_' + status;
  }

  function errorMessageFor(code, data) {
    if (data && typeof data.message === 'string' && data.message) return data.message;
    switch (code) {
      case 'network_error': return 'The TRYN backend is unreachable. Check the connection and retry.';
      case 'fetch_unavailable': return 'This environment cannot make HTTP requests.';
      case 'unauthorized': return 'The operator session is missing or expired. Sign in again.';
      case 'invalid_csrf': return 'The operator session needs to be refreshed. Sign in again.';
      case 'control_disabled': return 'Operator control is disabled on the server.';
      case 'too_many_attempts': return 'Too many failed attempts. Try again later.';
      case 'invalid_mode': return 'The requested state is not valid.';
      case 'system_off': return 'TRYN is not operational.';
      default: return 'The request could not be completed.';
    }
  }

  /**
   * Performs one request and always resolves.
   *
   * Resolves with `{ ok, status, data, error }`: `error` is `{ code, message }` or null, and an
   * HTTP or network failure never rejects, so a caller cannot mistake it for a success.
   */
  async function request(path, options) {
    const opts = options || {};
    const fetchFn = resolveFetch();
    if (!fetchFn) {
      return { ok: false, status: 0, data: null, error: { code: 'fetch_unavailable', message: errorMessageFor('fetch_unavailable') } };
    }

    const headers = {};
    const init = { method: opts.method || 'GET', credentials: 'same-origin', headers };
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(opts.body);
    }
    // A cookie-authenticated state-changing request echoes the CSRF value. When it is absent the
    // request is still sent: the server answers 403 and the UI asks the operator to sign in again.
    if (opts.csrf && csrfToken) headers[CSRF_HEADER] = csrfToken;

    let response;
    try {
      response = await fetchFn(baseUrl() + path, init);
    } catch (error) {
      // A transport failure gets the module's actionable message for the operator; the low-level
      // cause is kept as `detail` so it is still diagnosable rather than swallowed.
      return {
        ok: false,
        status: 0,
        data: null,
        error: {
          code: 'network_error',
          message: errorMessageFor('network_error'),
          detail: (error && error.message) || null
        }
      };
    }

    let data = null;
    try {
      const text = typeof response.text === 'function' ? await response.text() : '';
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }

    const ok = response.status >= 200 && response.status < 300;
    if (ok) return { ok: true, status: response.status, data, error: null };

    const code = errorCodeFor(response.status, data);
    return { ok: false, status: response.status, data, error: { code, message: errorMessageFor(code, data) } };
  }

  /** True when the failure means "the caller is not (or no longer) authorized". */
  function isAuthError(result) {
    return Boolean(result && (result.status === 401 || result.status === 403
      || (result.error && (result.error.code === 'unauthorized' || result.error.code === 'invalid_csrf'))));
  }

  /** Read-only system state. Public endpoint; no credentials are involved. */
  function getSystemMode() {
    return request('/api/system/mode');
  }

  /** Requests the persisted state change. Requires a live session and its CSRF value. */
  function setSystemMode(mode, reason) {
    const body = { mode };
    if (typeof reason === 'string' && reason.trim()) body.reason = reason.trim();
    return request('/api/system/mode', { method: 'POST', body, csrf: true });
  }

  function getSession() {
    return request('/api/auth/session');
  }

  /**
   * Exchanges the typed operator credential for a session.
   * The credential is passed straight through and is never retained here.
   */
  async function login(token) {
    const result = await request('/api/auth/session', { method: 'POST', body: { token } });
    if (result.ok && result.data && typeof result.data.csrfToken === 'string') {
      csrfToken = result.data.csrfToken;
    } else if (result.status === 401) {
      // The credential was rejected: drop any stale value rather than keeping a dead session.
      clearAuth();
    }
    return result;
  }

  function logout() {
    return request('/api/auth/session', { method: 'DELETE', csrf: true }).then((result) => {
      clearAuth();
      return result;
    });
  }

  // ------------------------------------------------------------------
  // Power state machine (pure, DOM-free, unit-testable)
  // ------------------------------------------------------------------

  function initialPowerState() {
    return { phase: 'loading', confirmedMode: null, pendingMode: null, message: null, needsAuth: false };
  }

  /** Anything that is not ON is treated as OFF: an unknown state is never shown as running. */
  function normalizeMode(value) {
    return String(value === undefined || value === null ? '' : value).trim().toUpperCase() === 'ON' ? 'ON' : 'OFF';
  }

  /**
   * Pure reducer for the power control.
   *
   * Invariant: `confirmedMode` changes only on LOAD_OK or SAVE_OK, so the control can never
   * display a state the server has not confirmed. SAVE_FAILED keeps the previous confirmed mode
   * and reports the failure instead.
   */
  function powerReducer(state, event) {
    const current = state || initialPowerState();
    const type = event && event.type;

    switch (type) {
      case 'LOAD_START':
        return { ...current, phase: 'loading', message: null };

      case 'LOAD_OK': {
        const raw = event.mode;
        const known = raw === 'ON' || raw === 'OFF';
        return {
          ...current,
          phase: 'idle',
          confirmedMode: normalizeMode(raw),
          pendingMode: null,
          needsAuth: false,
          message: known ? null : 'The backend reported "' + String(raw) + '" — treated as OFF.'
        };
      }

      case 'LOAD_FAILED':
        return {
          ...current,
          phase: 'error',
          message: event.message || 'The system state could not be read.',
          needsAuth: Boolean(event.needsAuth)
        };

      case 'TOGGLE_REQUESTED': {
        const target = normalizeMode(event.target);
        if (current.phase === 'saving' || current.phase === 'loading') return current;
        if (current.confirmedMode === target) return current;
        return { ...current, phase: 'saving', pendingMode: target, message: null };
      }

      case 'SAVE_OK':
        return {
          phase: 'idle',
          confirmedMode: normalizeMode(event.mode),
          pendingMode: null,
          message: null,
          needsAuth: false
        };

      case 'SAVE_FAILED':
        // confirmedMode is deliberately carried over unchanged: no false success.
        return {
          ...current,
          phase: 'error',
          pendingMode: null,
          message: event.message || 'The state change was not saved.',
          needsAuth: Boolean(event.needsAuth)
        };

      case 'AUTH_REQUIRED':
        return {
          ...current,
          phase: 'unauthorized',
          pendingMode: null,
          needsAuth: true,
          message: event.message || 'Sign in with the operator key to change the state.'
        };

      case 'DISMISS':
        return { ...current, message: null };

      default:
        return current;
    }
  }

  const api = {
    API_BASE,
    CSRF_HEADER,
    MODES,
    request,
    getSystemMode,
    setSystemMode,
    getSession,
    login,
    logout,
    isAuthError,
    normalizeMode,
    initialPowerState,
    powerReducer,
    getCsrfToken,
    clearAuth,
    setFetchImpl
  };

  if (global) global.TS_API = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : null));
