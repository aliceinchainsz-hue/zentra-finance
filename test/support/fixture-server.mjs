/** Test-only server adapter. Never selected by normal startup. */
export * from '../../src/server.mjs';
import {createApp as createProductionApp} from '../../src/server.mjs';
import {FinanceService} from './fixture-service.mjs';
import {assertFixtureDatabasePath} from './fixture-paths.mjs';
import {fixtureAppFactory} from './fixture-app.mjs';
export const createApp=fixtureAppFactory({assertPath:assertFixtureDatabasePath,
 openFixture:dbPath=>new FinanceService(dbPath),createProductionApp});
