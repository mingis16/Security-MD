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
  checkPatrol,
  MemoryDueIndex,
  PATROL_MEDIA_PURGE_CURSOR,
  patrolMember,
  processDuePatrols,
  processPatrolPhoto,
  purgePatrolMedia,
  rebuildPatrolIndex,
  type DueIndex,
  type MissedAlert,
  type PatrolSweepResult,
} from "./jobs/patrols";
export {
  checkPresence,
  ingestPingBatches,
  presenceMember,
  processDuePresence,
  rebuildPresenceIndex,
  type PresenceSweepResult,
  type TrackingAlert,
  type TrackingChanges,
} from "./jobs/tracking";
export {
  type ConsumerStats,
  type LiveEmitter,
  LivePublisher,
  LiveThrottle,
  PING_DEAD_KEY,
  PingConsumer,
  type PingConsumerOptions,
  type PipelineRedis,
} from "./jobs/live-pipeline";
export {
  faceKey,
  patrolMediaKeys,
  rawSelfieKey,
  S3ObjectStore,
  selfieKeys,
  type ObjectStore,
  type S3Config,
} from "./storage";

export { seedDemo, type SeedOptions, type SeedResult, type SimGuardKey } from "./seed/demo";
export {
  advanceDueAlerts,
  auditSchedulerDay,
  closeAlerts,
  detectAttendanceAlerts,
  detectWellness,
  type DueNotice,
  fallbackFor,
  loadRecipients,
  markSent,
  maskAddress,
  messagesUsed,
  monthStart,
  type Outgoing,
  forgetPushToken,
  pendingOutgoing,
  pruneWebPush,
  queueGuardPush,
  queueNotifications,
  queueTestMessage,
  type RecipientWithAddress,
  recordDelivery,
  runAlertTick,
  STALE_QUEUED_MS,
  tenantSettings,
  tenantsWithAlertWork,
  touchWebPush,
  wellnessAnswered,
} from "./jobs/alerts";
