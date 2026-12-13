/**
 * The single place tests pin the current registered schema version.
 * A new migration changes this one line (plus the migration's own tests);
 * every other test reads SCHEMA_VERSION from src/core/schema.mjs.
 */
import { SCHEMA_VERSION } from '../../src/core/schema.mjs';
export const EXPECTED_SCHEMA_VERSION = 10;
export const CURRENT_SCHEMA_VERSION = SCHEMA_VERSION;

/** Registered migration manifest rows expected after upgrading to the current schema. */
export const MIGRATION_CHAIN = Object.freeze(Array.from({length: EXPECTED_SCHEMA_VERSION - 1}, (_, i) => Object.freeze({version: BigInt(i + 2), from_version: BigInt(i + 1)})));
export const MIGRATION_PAIRS = Object.freeze(MIGRATION_CHAIN.map(row => [row.version, row.from_version]));
export const MIGRATION_VERSIONS = Object.freeze(MIGRATION_CHAIN.map(row => Number(row.version)));
