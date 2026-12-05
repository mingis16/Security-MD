export { createDb, newId, withTenant, type Db, type Tx, type CreateDbOptions } from "./client";
export * as schema from "./schema";
export {
  generateRoster,
  topUpRosters,
  type TopUpResult,
  type RosterGenerateOptions,
  type RosterGenerateResult,
} from "./jobs/roster";
export {
  importStaffBatch,
  IMPORT_BATCH_SIZE,
  payPeriodStart,
  runStaffImportJob,
  type ImportBatchOptions,
  type ImportBatchResult,
} from "./jobs/staff-import";
export {
  processReferencePhoto,
  purgeLeftGuardPhotos,
  purgeOldSelfies,
  SELFIE_PURGE_CURSOR,
  stampSelfie,
  watermarkLines,
  type PurgeResult,
  type ReferenceOutcome,
  type StampOutcome,
} from "./jobs/selfies";
export {
  faceKey,
  rawSelfieKey,
  S3ObjectStore,
  selfieKeys,
  type ObjectStore,
  type S3Config,
} from "./storage";
