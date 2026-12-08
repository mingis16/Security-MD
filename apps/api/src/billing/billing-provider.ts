import { Inject, Injectable, Logger } from "@nestjs/common";
import { type BillingMail, type Db, type InvoiceRow, markMailSent } from "@guardops/db";
import { DB } from "../infra/infra.module.js";
import { Mailer } from "../mail/mailer.js";

/**
 * How invoices reach companies and how they pay (spec §12.4: "manual invoicing and payments behind a
 * BillingProvider interface"). Today only the manual provider exists: the invoice PDF is emailed to
 * the owners and the platform records bank / mobile-money payments by hand.
 *
 * STUB: online payment (card, mobile-money checkout, payment links) is not built. A future provider
 * implements `paymentLink` and calls the same "record payment" code from its webhook.
 */
export abstract class BillingProvider {
  abstract readonly kind: string;
  /** Deliver an issued invoice (emails already queued in notifications_log, one per owner). */
  abstract deliver(
    invoice: InvoiceRow,
    pdf: Buffer,
    mails: BillingMail[],
  ): Promise<{ sent: number; failed: number }>;
  /** A link where the company can pay online, or null (pay by bank or mobile money). */
  abstract paymentLink(invoice: InvoiceRow): Promise<string | null>;
}

@Injectable()
export class ManualBillingProvider extends BillingProvider {
  readonly kind = "manual";
  private readonly logger = new Logger("Billing");

  constructor(
    private readonly mailer: Mailer,
    @Inject(DB) private readonly db: Db,
  ) {
    super();
  }

  async deliver(invoice: InvoiceRow, pdf: Buffer, mails: BillingMail[]) {
    let sent = 0;
    let failed = 0;
    for (const m of mails) {
      try {
        await this.mailer.send({
          to: m.to,
          subject: m.subject,
          text: m.text,
          attachments: [
            {
              filename: `${invoice.number ?? "invoice"}.pdf`,
              content: pdf,
              contentType: "application/pdf",
            },
          ],
        });
        await markMailSent(this.db, m, { ok: true });
        sent++;
      } catch (err) {
        this.logger.warn(
          { invoice: invoice.id, err: (err as Error).message },
          "invoice email failed",
        );
        await markMailSent(this.db, m, { ok: false, error: (err as Error).message });
        failed++;
      }
    }
    return { sent, failed };
  }

  async paymentLink(): Promise<string | null> {
    return null; // STUB: online payments not built (pay by bank or mobile money).
  }
}

/** Plain emails about billing (status changes, trial reminders) sent by the API. */
@Injectable()
export class BillingMailer {
  constructor(
    private readonly mailer: Mailer,
    @Inject(DB) private readonly db: Db,
  ) {}

  async sendAll(mails: BillingMail[]): Promise<void> {
    for (const m of mails) {
      try {
        await this.mailer.send({ to: m.to, subject: m.subject, text: m.text });
        await markMailSent(this.db, m, { ok: true });
      } catch (err) {
        await markMailSent(this.db, m, { ok: false, error: (err as Error).message });
      }
    }
  }
}
