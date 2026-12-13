import { parentPort, workerData } from 'node:worker_threads';
import { assertFixtureDatabasePath, adoptFixtureRootProof } from './fixture-paths.mjs';

let rejectedBeforeAdoption = false;
try { assertFixtureDatabasePath(workerData.target); }
catch (error) { rejectedBeforeAdoption = error.code === 'FIXTURE_PATH_REJECTED'; }
adoptFixtureRootProof(workerData.proof);
parentPort.postMessage({ rejectedBeforeAdoption, accepted: assertFixtureDatabasePath(workerData.target) });
