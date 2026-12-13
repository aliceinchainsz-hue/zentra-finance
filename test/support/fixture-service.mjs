/** Explicit test fixture class; production FinanceService has no seedDemo. */
export * from '../../src/core/service.mjs';
import {FinanceService as ProductionFinanceService} from '../../src/core/service.mjs';
import {seedSyntheticDemo} from './synthetic-demo.mjs';
import {assertFixtureDatabasePath} from './fixture-paths.mjs';
export {fixtureRootProof,adoptFixtureRootProof} from './fixture-paths.mjs';
export class FinanceService extends ProductionFinanceService {
 constructor(dbPath){super(assertFixtureDatabasePath(dbPath));}
 seedDemo(){return seedSyntheticDemo(this);}
}
