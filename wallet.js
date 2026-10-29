/* ============================================================
   TRAVIS SCOTT — WALLET page behavior (wallet.js)
   Depends on: app.js, api-client.js

   This page is read-only. Everything it shows comes from the
   backend's validated wallet view (`GET /api/wallet`): the configured
   public address and either a verified SOL balance read from the
   operator's own RPC endpoint, or an explicit reason for absence.

   Nothing here requests or displays a private key, recovery phrase or
   secret; the copy button copies the public address, which is public
   information and cannot move funds. A failed or missing balance
   renders as "—": an RPC failure is never shown as a zero balance,
   and a verified zero is shown as "0 SOL". The page issues only the
   one read request and starts no scan, evaluation, position change,
   journal write, signing or broadcast of any kind.
============================================================ */

(function () {
  'use strict';

  const api = window.TS_API;

  const solBalance = document.getElementById('solBalance');
  const balanceNote = document.getElementById('balanceNote');
  const headerCount = document.getElementById('headerCount');
  const walletNote = document.getElementById('walletNote');
  const walletRefresh = document.getElementById('walletRefresh');
  const walletAddress = document.getElementById('walletAddress');
  const copyBtn = document.getElementById('copyBtn');
  const walletNetwork = document.getElementById('walletNetwork');
  const walletSource = document.getElementById('walletSource');
  const walletRetrieved = document.getElementById('walletRetrieved');
  const walletTokens = document.getElementById('walletTokens');
  const walletTrading = document.getElementById('walletTrading');

  const NOTES = {
    loading: 'LOADING WALLET INFORMATION…',
    unavailable: 'WALLET INFORMATION UNAVAILABLE — THE API CLIENT DID NOT LOAD',
    failed: 'THE WALLET INFORMATION COULD NOT BE READ — RETRY'
  };

  const REASONS = {
    public_key_not_configured: 'NO PUBLIC WALLET ADDRESS IS CONFIGURED ON THIS INSTANCE. SET WALLET_PUBLIC_KEY SERVER-SIDE; NO ADDRESS IS EVER DERIVED FROM A PRIVATE KEY.',
    public_key_invalid: 'THE CONFIGURED WALLET_PUBLIC_KEY IS NOT A VALID SOLANA PUBLIC ADDRESS.',
    rpc_not_configured: 'NO SOLANA RPC ENDPOINT IS CONFIGURED FOR THE BALANCE READ. SET SOLANA_RPC_URL (OR A HELIUS RPC CONFIGURATION) SERVER-SIDE.',
    rpc_unreachable: 'THE BALANCE COULD NOT BE READ FROM THE CONFIGURED RPC ENDPOINT. THIS IS NOT A ZERO BALANCE.',
    rpc_error: 'THE RPC ENDPOINT REPLIED WITH AN ERROR. THIS IS NOT A ZERO BALANCE.',
    timeout: 'THE BALANCE READ TIMED OUT. THIS IS NOT A ZERO BALANCE.',
    rate_limited: 'THE BALANCE READ WAS RATE LIMITED. THIS IS NOT A ZERO BALANCE.',
    malformed_response: 'THE RPC ENDPOINT SENT A REPLY THIS PAGE DOES NOT UNDERSTAND. THIS IS NOT A ZERO BALANCE.'
  };

  // Null only when the API client itself did not load, so the page can never present a
  // wallet-looking figure without a client to read the backend with.
  let state = api ? api.initialWalletState() : null;

  function el(tagName, className, text) {
    const node = document.createElement(tagName);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = text;
    return node;
  }

  /** An absent value is a dash, never a zero. */
  function orDash(value) {
    return value === null || value === undefined || value === '' ? '—' : value;
  }

  /** Truncated public address for display; copying always uses the full value. */
  function shortAddress(value) {
    if (typeof value !== 'string' || !value) return null;
    if (value.length <= 12) return value;
    return value.slice(0, 4) + '…' + value.slice(-4);
  }

  function balanceText(view) {
    if (!view || view.balanceValue === null) return null;
    const text = view.balanceValue.toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
    return (view.balanceValue < 0 ? '-' : '') + text + ' ' + (view.balanceSymbol || 'SOL');
  }

  function reasonText(view) {
    // The server message is preferable when it carries one; the reason mapping is the fallback.
    if (view && view.message) return view.message;
    if (view && view.reason && REASONS[view.reason]) return REASONS[view.reason];
    return 'THE BALANCE CANNOT BE VERIFIED RIGHT NOW.';
  }

  function render() {
    if (!solBalance || !balanceNote || !headerCount || !walletNote
      || !walletRefresh || !walletAddress) return;

    const view = state ? state.data : null;
    const failed = Boolean(state && state.phase === 'error');
    const loading = !state || state.phase === 'loading';

    walletNote.textContent = failed && state.message
      ? state.message
      : (loading ? NOTES.loading : (!view || view.available ? 'PAPER · SIMULATED — READ ONLY' : reasonText(view)));
    walletNote.classList.toggle('is-error', failed || Boolean(!loading && state.loaded && view && view.available === false));
    walletRefresh.disabled = loading;
    walletRefresh.setAttribute('aria-busy', String(loading));

    headerCount.textContent = !view ? '—'
      : (view.available ? 'VERIFIED · PAPER' : 'BALANCE UNVERIFIED');

    // Balance figures come only from a verified backend answer. A verified zero renders as
    // "0 SOL"; anything else unverified renders as a dash, never as a fabricated zero.
    solBalance.textContent = orDash(balanceText(view));
    balanceNote.textContent = loading
      ? 'CHECKING THE CONFIGURED WALLET…'
      : (view && view.available ? 'VERIFIED PUBLIC BALANCE — READ ONLY' : reasonText(view));

    // The public address row. The copy button copies the full public value from the response.
    const full = view ? view.address : null;
    walletAddress.textContent = full ? shortAddress(full) : '—';
    walletAddress.setAttribute('title', full || '');
    copyBtn.disabled = !full;

    walletNetwork.textContent = orDash(view && view.network);
    walletSource.textContent = orDash(view && view.source);
    walletRetrieved.textContent = orDash(view && view.retrievedAt ? api.formatRecordedAt(view.retrievedAt) : null);
    walletTokens.textContent = view && view.tokens && view.tokens.supported
      ? 'SUPPORTED' : (view && view.tokens ? 'NOT SUPPORTED YET' : '—');
    // The trading line always says what the backend confirmed: paper only, live never on.
    walletTrading.textContent = 'PAPER ONLY · LIVE DISABLED';
  }

  /** The view is rendered only from a response the backend actually sent. */
  async function load() {
    dispatch({ type: 'WALLET_LOAD_START' });
    const result = await api.getWallet();
    if (!result.ok) {
      dispatch({
        type: 'WALLET_LOAD_FAILED',
        error: result.error ? result.error.code : 'http_' + result.status,
        message: result.error && result.error.message ? result.error.message : NOTES.failed
      });
      return;
    }
    const view = api.walletViewFrom(result.data);
    if (view === null) {
      // A 200 with an unexpected body is not "no wallet": it is an unreadable response.
      dispatch({ type: 'WALLET_INVALID_PAYLOAD' });
      return;
    }
    dispatch({ type: 'WALLET_LOAD_OK', data: view });
  }

  function dispatch(event) {
    state = api.walletReducer(state, event);
    render();
  }

  if (!api) {
    // The client did not load: say so rather than show an empty or fabricated wallet.
    render();
    if (walletRefresh) walletRefresh.disabled = true;
    if (copyBtn) copyBtn.disabled = true;
    return;
  }

  if (walletRefresh) {
    // A refresh re-requests the wallet view. It never signs, sends or mutates anything.
    walletRefresh.addEventListener('click', () => { load(); });
  }

  if (copyBtn) {
    // Copies the full public address locally. Public addresses cannot move funds.
    copyBtn.addEventListener('click', () => {
      const full = state && state.data ? state.data.address : null;
      if (!full) return;
      TS.copyToClipboard(full, copyBtn);
    });
  }

  render();
  load();
})();
