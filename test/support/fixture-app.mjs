/** Dependency-injected adapter: safe to verify without services or accounts. */
export function fixtureAppFactory({ assertPath, openFixture, createProductionApp }) {
  return function createApp(options = {}) {
    const { seed = false, ...productionOptions } = options;
    if (typeof seed !== 'boolean') throw new TypeError('Fixture seed must be an explicit boolean.');
    productionOptions.dbPath = assertPath(productionOptions.dbPath);
    if (productionOptions.dbPath === ':memory:') throw new Error('HTTP fixtures require their own temporary file database');
    if (seed) {
      const fixture = openFixture(productionOptions.dbPath);
      try { fixture.seedDemo(); } finally { fixture.close(); }
    }
    return createProductionApp(productionOptions);
  };
}
