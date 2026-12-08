import { Injectable, Logger } from "@nestjs/common";
import { createTransport, type Transporter } from "nodemailer";
import type { Env } from "../config/env.js";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  /** e.g. the invoice PDF (Phase 9). */
  attachments?: { filename: string; content: Buffer; contentType: string }[];
}

/** Email goes through this interface (spec §17: every external service has a dev implementation). */
export abstract class Mailer {
  abstract send(msg: MailMessage): Promise<void>;
}

/** Dev/test: writes the email to the log instead of sending it. Links can be copied from the log. */
@Injectable()
export class ConsoleMailer extends Mailer {
  private readonly logger = new Logger("Mail");
  readonly sent: MailMessage[] = [];

  async send(msg: MailMessage): Promise<void> {
    this.sent.push(msg);
    if (this.sent.length > 100) this.sent.shift();
    this.logger.log(
      { to: msg.to, subject: msg.subject, attachments: msg.attachments?.map((a) => a.filename) },
      `[console mail]\n${msg.text}`,
    );
  }
}

/** SMTP (Mailpit in dev at http://localhost:8025, any SMTP relay in production). */
export class SmtpMailer extends Mailer {
  private readonly transport: Transporter;

  constructor(private readonly env: Env) {
    super();
    this.transport = createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      ...(env.SMTP_USER && { auth: { user: env.SMTP_USER, pass: env.SMTP_PASSWORD ?? "" } }),
    });
  }

  async send(msg: MailMessage): Promise<void> {
    await this.transport.sendMail({
      from: this.env.SMTP_FROM,
      to: msg.to,
      subject: msg.subject,
      text: msg.text,
      ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
    });
  }
}
