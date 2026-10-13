/* ============================================================
   TRAVIS SCOTT — mock data (mock-data.js)

   Every fake value shown anywhere in the frontend comes from
   this file. Nothing is hard-coded into the HTML or page scripts.

   Later, swapping this file's contents for real responses from
   the TRYN backend/API is the entire migration:

     MOCK DATA (this file)
       ↓
     TRYN API
       ↓
     REAL DATA

   No layout, chart, or interaction code needs to change.
============================================================ */

window.TS_MOCK = {

  // ----------------------------------------------------------
  // HOME
  // ----------------------------------------------------------
  home: {
    off: {
      balance: '$1,000.00',
      pnl: '+$0.00',
      positions: '0',
      winRate: '—',
      activityMessage: 'TRAVIS SCOTT is currently offline.',
      activityTimestamp: 'just now'
    },
    on: {
      balance: '$1,000.00',
      pnl: '+$0.00',
      positions: '0',
      winRate: '—',
      activityMessage: 'TRAVIS SCOTT is now online. Monitoring markets.',
      activityTimestamp: 'just now'
    }
  },

  // ----------------------------------------------------------
  // LIVE
  // ----------------------------------------------------------
  live: {
    scanner: {
      symbol: '$TOKEN',
      network: 'SOLANA',
      marketCap: '$124K',
      liquidity: '$38K',
      age: '4m'
    },
    priceSeries: [
      0.001180, 0.001192, 0.001188, 0.001205, 0.001221, 0.001215,
      0.001230, 0.001227, 0.001244, 0.001238, 0.001252, 0.001248,
      0.001260, 0.001255, 0.001240
    ],
    volumeSeries: [22, 34, 18, 41, 55, 30, 47, 62, 38, 50, 44, 58],
    analysis: [
      { name: 'LIQUIDITY', pass: true },
      { name: 'VOLUME', pass: true },
      { name: 'MOMENTUM', pass: true },
      { name: 'CONTRACT', pass: true }
    ],
    analysisStatus: 'ANALYZING',
    activityFeed: [
      'TOKEN DETECTED',
      'LIQUIDITY CHECK',
      'CONTRACT ANALYZED',
      'MOMENTUM CHECK',
      'ANALYZING'
    ]
  },

  // ----------------------------------------------------------
  // POSITIONS
  //
  // Deliberately absent. The Positions page renders the persisted
  // paper-trading positions read from the TRYN backend, and no mock
  // position exists that a failed read could fall back to.
  // ----------------------------------------------------------

  // ----------------------------------------------------------
  // WALLET
  // ----------------------------------------------------------
  wallet: {
    info: {
      address: '7xK...9P2',
      fullAddress: '7xKQpN4dY2Wm8FvR3eLh1jTz6cB9sA5uD0nGxYt9P2',
      network: 'SOLANA',
      status: 'CONNECTED'
    },
    balance: {
      total: '$1,024.50',
      available: '$874.50',
      inPositions: '$150.00'
    },
    performance: [
      { label: 'TODAY', amount: '+$24.50', pct: '+2.45%' },
      { label: 'THIS WEEK', amount: '+$86.20', pct: '+8.62%' },
      { label: 'TOTAL', amount: '+$124.50', pct: '+12.45%' }
    ],
    allocation: [
      { label: 'AVAILABLE', value: '$874.50' },
      { label: 'ACTIVE POSITIONS', value: '$150.00' },
      { label: 'RESERVED', value: '$0.00' }
    ],
    // 7-day mock equity curve.
    balanceHistory: [
      900.00, 912.40, 905.10, 928.30, 941.00, 962.80, 955.40, 978.20, 994.60, 1012.10, 1000.00, 1024.50
    ]
  },

  // ----------------------------------------------------------
  // SETTINGS
  // ----------------------------------------------------------
  settings: {
    system: {
      status: { label: 'SYSTEM STATUS', value: true, onText: 'ONLINE', offText: 'OFFLINE' },
      automation: { label: 'AUTOMATION', value: true, onText: 'ENABLED', offText: 'DISABLED' },
      market: { label: 'MARKET', value: 'MEMECOINS' },
      mode: { label: 'MODE', value: 'AUTONOMOUS' }
    },
    risk: {
      maxPositionSize: { label: 'MAX POSITION SIZE', value: 150, min: 25, max: 500, step: 25, format: (v) => '$' + v },
      maxDailyLoss: { label: 'MAX DAILY LOSS', value: 100, min: 25, max: 500, step: 25, format: (v) => '$' + v },
      maxOpenPositions: { label: 'MAX OPEN POSITIONS', value: 3, min: 1, max: 10, step: 1, format: (v) => String(v) },
      stopLoss: { label: 'STOP LOSS', value: 10, min: 5, max: 50, step: 5, format: (v) => v + '%' },
      takeProfit: { label: 'TAKE PROFIT', value: 25, min: 5, max: 100, step: 5, format: (v) => v + '%' }
    },
    params: {
      scanFrequency: { label: 'SCAN FREQUENCY', value: 10, min: 1, max: 60, step: 1, format: (v) => v + 's' },
      minLiquidity: { label: 'MINIMUM LIQUIDITY', value: 25, min: 5, max: 100, step: 5, format: (v) => '$' + v + 'K' },
      minVolume: { label: 'MINIMUM VOLUME', value: 10, min: 5, max: 100, step: 5, format: (v) => '$' + v + 'K' },
      maxTokenAge: { label: 'MAX TOKEN AGE', value: 30, min: 5, max: 120, step: 5, format: (v) => v + 'm' }
    },
    notifications: {
      tradeExecuted: { label: 'TRADE EXECUTED', value: true },
      positionClosed: { label: 'POSITION CLOSED', value: true },
      newTokenDetected: { label: 'NEW TOKEN DETECTED', value: true },
      systemError: { label: 'SYSTEM ERROR', value: true }
    }
  }
};
