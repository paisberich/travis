const SOLANA_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_LABEL_LENGTH = 128;

function cleanText(value, maxLength = MAX_LABEL_LENGTH) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text ? text.slice(0, maxLength) : null;
}

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function hasValue(value) {
  return value !== undefined && value !== null
    && !(typeof value === 'string' && value.trim() === '');
}

function nonNegative(value, field, issues, { positive = false } = {}) {
  const parsed = finiteNumber(value);
  if (parsed === null) {
    if (hasValue(value)) issues.push(`invalid_${field}`);
    return null;
  }
  if (parsed < 0 || (positive && parsed === 0)) {
    issues.push(`invalid_${field}`);
    return null;
  }
  return parsed;
}

function percent(value, field, issues) {
  const parsed = finiteNumber(value);
  if (parsed === null) {
    if (hasValue(value)) issues.push(`invalid_${field}`);
    return null;
  }
  if (parsed < -100 || parsed > 100_000) {
    issues.push(`invalid_${field}`);
    return null;
  }
  return parsed;
}

function count(value, field, issues) {
  const parsed = finiteNumber(value);
  if (parsed === null) {
    if (hasValue(value)) issues.push(`invalid_${field}`);
    return null;
  }
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    issues.push(`invalid_${field}`);
    return null;
  }
  return parsed;
}

function address(value) {
  return typeof value === 'string' && SOLANA_ADDRESS_RE.test(value) ? value : null;
}

function safePairUrl(value) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    const allowedHost = ['dexscreener.com', 'www.dexscreener.com'].includes(url.hostname.toLowerCase());
    if (url.protocol !== 'https:' || !allowedHost || url.username || url.password || url.search || url.hash) {
      return null;
    }
    return url.toString().slice(0, 512);
  } catch {
    return null;
  }
}

function normalizeDexPair(pair, {
  fetchedAt = Date.now(),
  cacheState = 'fresh',
  observedAt = Date.now(),
  staleAfterMs = 120_000
} = {}) {
  const issues = [];
  if (!pair || typeof pair !== 'object' || Array.isArray(pair)) {
    return { candidate: null, issues: ['invalid_pair_payload'] };
  }
  if (String(pair.chainId || '').toLowerCase() !== 'solana') {
    return { candidate: null, issues: ['unsupported_chain'] };
  }

  const tokenAddress = address(pair.baseToken?.address);
  const pairAddress = address(pair.pairAddress);
  if (!tokenAddress || !pairAddress) {
    return {
      candidate: null,
      issues: [!tokenAddress ? 'invalid_token_address' : null, !pairAddress ? 'invalid_pair_address' : null].filter(Boolean)
    };
  }

  const priceUsd = nonNegative(pair.priceUsd, 'price_usd', issues, { positive: true });
  const liquidityUsd = nonNegative(pair.liquidity?.usd, 'liquidity_usd', issues);
  const marketCapUsd = nonNegative(pair.marketCap, 'market_cap_usd', issues);
  const fdvUsd = nonNegative(pair.fdv, 'fdv_usd', issues);
  const priceNative = nonNegative(pair.priceNative, 'price_native', issues, { positive: true });
  const poolBaseAmount = nonNegative(pair.liquidity?.base, 'pool_base_amount', issues);
  const poolQuoteAmount = nonNegative(pair.liquidity?.quote, 'pool_quote_amount', issues);
  const volume = {};
  const priceChange = {};
  const transactions = {};

  for (const period of ['m5', 'h1', 'h6', 'h24']) {
    volume[period] = nonNegative(pair.volume?.[period], `volume_${period}_usd`, issues);
    priceChange[period] = percent(pair.priceChange?.[period], `price_change_${period}`, issues);
    const buys = count(pair.txns?.[period]?.buys, `buys_${period}`, issues);
    const sells = count(pair.txns?.[period]?.sells, `sells_${period}`, issues);
    if (buys !== null && sells !== null && !Number.isSafeInteger(buys + sells)) {
      issues.push(`invalid_transactions_${period}_total`);
    }
    transactions[period] = {
      buys,
      sells,
      total: buys === null || sells === null || !Number.isSafeInteger(buys + sells) ? null : buys + sells
    };
  }

  const pairCreatedAt = finiteNumber(pair.pairCreatedAt);
  const createdAt = pairCreatedAt !== null && pairCreatedAt > 0 && pairCreatedAt <= 8.64e15
    ? pairCreatedAt
    : null;
  if ((pairCreatedAt !== null && !createdAt) || (hasValue(pair.pairCreatedAt) && pairCreatedAt === null)) {
    issues.push('invalid_pair_created_at');
  }
  if (createdAt && createdAt > observedAt + 60_000) issues.push('future_pair_created_at');
  const ageMinutes = createdAt ? Math.max(0, (observedAt - createdAt) / 60_000) : null;

  const requiredMetrics = [priceUsd, liquidityUsd, volume.h1, transactions.m5.total, ageMinutes];
  const presentRequired = requiredMetrics.filter((value) => value !== null).length;
  const freshnessMs = Math.max(0, observedAt - fetchedAt);
  const isStale = cacheState === 'stale' || freshnessMs > staleAfterMs;
  const hasInvalidMetric = issues.some((issue) => issue.startsWith('invalid_') || issue.startsWith('future_'));
  const qualityStatus = isStale
    ? 'stale'
    : hasInvalidMetric
      ? 'invalid'
      : issues.length
        ? 'degraded'
        : presentRequired < requiredMetrics.length
          ? 'partial'
          : 'good';

  const candidate = {
    token: {
      address: tokenAddress,
      symbol: cleanText(pair.baseToken?.symbol, 32),
      name: cleanText(pair.baseToken?.name)
    },
    pair: {
      address: pairAddress,
      chain: 'solana',
      dex: cleanText(pair.dexId, 64),
      quoteToken: pair.quoteToken && typeof pair.quoteToken === 'object' ? {
        address: address(pair.quoteToken.address),
        symbol: cleanText(pair.quoteToken.symbol, 32),
        name: cleanText(pair.quoteToken.name)
      } : null,
      url: safePairUrl(pair.url)
    },
    market: {
      priceUsd,
      priceNative,
      priceChange,
      liquidityUsd,
      marketCapUsd,
      fdvUsd,
      volume,
      transactions
    },
    pool: {
      baseAmount: poolBaseAmount,
      quoteAmount: poolQuoteAmount
    },
    timestamps: {
      pairCreatedAt: createdAt === null ? null : new Date(createdAt).toISOString(),
      providerFetchedAt: new Date(fetchedAt).toISOString(),
      observedAt: new Date(observedAt).toISOString(),
      ageMinutes
    },
    provider: {
      source: 'dexscreener',
      cacheState
    },
    dataQuality: {
      status: qualityStatus,
      completeness: Math.round((presentRequired / requiredMetrics.length) * 100),
      freshnessMs,
      issues
    },
    enrichment: null,
    anomalies: [],
    filter: null,
    ranking: null
  };

  return { candidate, issues: [...issues] };
}

module.exports = {
  SOLANA_ADDRESS_RE,
  address,
  cleanText,
  finiteNumber,
  hasValue,
  safePairUrl,
  normalizeDexPair
};
