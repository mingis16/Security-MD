import { randomUUID } from "node:crypto";
import { Logger } from "@nestjs/common";
import type { GuardPushKind } from "@guardops/shared";
import type { JobQueue } from "../queue/job-queue.js";

export interface PushMessage {
  tenantId: string;
  userIds: string[];
  /** Which text the guard sees (shared `renderGuardPush`, in the guard's language). */
  kind: GuardPushKind;
  data: Record<string, string>;
}

/**
 * App pushes to guards (spec §12.2 "Guards get changes in real time by push"). Problems that managers
 * must hear about (SOS, fake GPS, patrol issues…) are alerts with escalation ladders, not pushes.
 */
export abstract class PushNotifier {
  abstract send(msg: PushMessage): Promise<void>;
}

/**
 * Phase 7: hands the push to the worker (notify queue → Expo push service, or the console in dev).
 * Never fails the request: a push that could not be queued is logged and the change still saves.
 */
export class QueuedPushNotifier extends PushNotifier {
  private readonly logger = new Logger("Push");
  /** The last messages queued (tests look at these). */
  readonly sent: PushMessage[] = [];

  constructor(private readonly queue: JobQueue) {
    super();
  }

  async send(msg: PushMessage): Promise<void> {
    if (!msg.userIds.length) return;
    this.sent.push(msg);
    if (this.sent.length > 200) this.sent.shift();
    // Large lists go in chunks (the job allows up to 1,000 people).
    for (let i = 0; i < msg.userIds.length; i += 1000) {
      const userIds = msg.userIds.slice(i, i + 1000);
      await this.queue
        .enqueueNotify(
          { type: "guard_push", tenantId: msg.tenantId, userIds, kind: msg.kind, data: msg.data },
          `push-${randomUUID()}`,
        )
        .catch((err: unknown) =>
          this.logger.warn(
            { err: (err as Error).message, tenantId: msg.tenantId, kind: msg.kind },
            "push not queued",
          ),
        );
    }
  }
}
