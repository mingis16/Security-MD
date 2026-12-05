import { Logger } from "@nestjs/common";

export interface PushMessage {
  tenantId: string;
  userIds: string[];
  /** i18n key of the message, e.g. "push.shiftAdded". */
  kind:
    | "shift_added"
    | "shift_removed"
    | "shift_changed"
    | "open_shift"
    | "sos"
    | "fraud"
    | "reference_photo"
    | "patrol_issue"
    | "patrol_missed";
  data: Record<string, string>;
}

/**
 * Push notifications to guards (spec §12.2 "Guards get changes in real time by push").
 * Real providers (FCM/APNs) arrive in Phase 7; until then this is a visible STUB in the logs.
 */
export abstract class PushNotifier {
  abstract send(msg: PushMessage): Promise<void>;
}

export class ConsolePushNotifier extends PushNotifier {
  private readonly logger = new Logger("Push");
  readonly sent: PushMessage[] = [];

  async send(msg: PushMessage): Promise<void> {
    this.sent.push(msg);
    if (this.sent.length > 200) this.sent.shift();
    this.logger.log(
      { tenantId: msg.tenantId, users: msg.userIds.length, kind: msg.kind },
      "STUB push (real push arrives in Phase 7)",
    );
  }
}
