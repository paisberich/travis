function createVerifiedRiskStore(initialEngaged = false) {
  let state = {
    engaged: Boolean(initialEngaged),
    reason: initialEngaged ? 'configured_at_startup' : null,
    actor: 'test_fixture',
    updatedAt: new Date().toISOString()
  };
  let lastLossAt = null;
  const signals = new Map();

  return {
    getKillSwitch: () => ({ ...state }),
    setKillSwitch({ engaged, reason = null, actor = 'test', source = 'test', at = Date.now() }) {
      state = { engaged, reason, actor, updatedAt: new Date(at).toISOString() };
      return { ...state, source, persisted: true };
    },
    recoverKillSwitch({ reason = 'authorized_recovery', actor, source, at = Date.now() } = {}) {
      state = { engaged: true, reason, actor, updatedAt: new Date(at).toISOString() };
      return { ...state, source, persisted: true, recovered: true };
    },
    getLastLossAt: () => lastLossAt,
    setLastLossAt(at = Date.now()) { lastLossAt = new Date(at).toISOString(); return lastLossAt; },
    clearLastLoss() { lastLossAt = null; },
    listSignals: () => Array.from(signals, ([tokenAddress, registeredAt]) => ({ tokenAddress, registeredAt })),
    putSignal(tokenAddress, at = Date.now()) { signals.set(tokenAddress, at); return new Date(at).toISOString(); },
    getSignal: (tokenAddress) => signals.get(tokenAddress) ?? null,
    clearSignals: () => signals.clear()
  };
}

module.exports = { createVerifiedRiskStore };
