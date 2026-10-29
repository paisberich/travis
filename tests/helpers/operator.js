/**
 * Shared operator credential for tests.
 *
 * Every state-changing route requires the operator token, and it is fail-closed when no token is
 * configured, so a test that exercises one of those routes must configure the token and send it.
 * The value is a test fixture: it is never a real credential and it never belongs in `.env`.
 */
const OPERATOR_TOKEN = 'test-operator-token-abcdefghijklmnop';
const OPERATOR_HEADER = 'x-tryn-control-token';

/** Adds the operator token to a createConfig() override map. Explicit overrides win. */
function operatorConfig(overrides = {}) {
  return { TRYN_CONTROL_TOKEN: OPERATOR_TOKEN, ...overrides };
}

/** Adds the operator header to a supertest request. */
function withOperator(requestBuilder) {
  return requestBuilder.set(OPERATOR_HEADER, OPERATOR_TOKEN);
}

module.exports = {
  OPERATOR_TOKEN,
  OPERATOR_HEADER,
  operatorConfig,
  withOperator
};
