/**
 * Email: Resend over HTTPS first, SMTP when Resend is not set up.
 *
 *   RESEND_API_KEY
 *
 * With the key set, every email goes out through Resend's HTTPS API from
 * RESEND_FROM below (donotreply@bombinoexp.com, the website's sender), and the
 * SMTP settings are ignored. Railway blocks outbound SMTP ports on its Hobby
 * plan, so on Railway this is the path that actually delivers. Resend only
 * sends from a domain verified in its dashboard (bombinoexp.com's SPF and DKIM
 * DNS records).
 *
 *   SMTP_CUSTOMER_HOST, SMTP_CUSTOMER_PORT, SMTP_CUSTOMER_USER, SMTP_CUSTOMER_PASS
 *
 * When all four are set, mail goes out from that mailbox (Microsoft 365,
 * donotreply@bombinoexp.com, the same one the website uses) and the settings
 * below are ignored.
 *
 *   SMTP_HOST, SMTP_PORT (default 587), SMTP_USER, SMTP_PASS, MAIL_FROM
 *
 * For now a Google account sends everything, with an app password:
 *
 *   MAIL_FROM=<the Gmail / Workspace address>   GOOGLE_APP_PASS=<app password>
 *
 * With GOOGLE_APP_PASS set (also read as `google_app_pass`), SMTP_HOST defaults
 * to smtp.gmail.com on 465, SMTP_PASS to the app password, and the login
 * (SMTP_USER) to the MAIL_FROM address, or the other way round: either one
 * names both, since Gmail sends only as the account it logs in as. A bare
 * address is shown as "Bombino Express <address>". Moving to Bombino's own
 * server later is setting SMTP_* explicitly.
 *
 * Port 465 is implicit TLS; anything else starts plain and upgrades with
 * STARTTLS, which nodemailer requires the server to offer (`requireTLS`), so a
 * misconfigured server fails to send rather than sending a login in the clear.
 *
 * Not configured is a normal state until Bombino hands over the details: every
 * send then returns `{ ok: false, error: "not configured" }`, the caller records
 * that, and ops can resend once it is set. Nothing throws.
 *
 * ── Secrets ────────────────────────────────────────────────────────────────
 *
 * The account-ready email carries the customer's ITD password (their choice of
 * design, not ours — see docs/account-review.md). So every error that leaves
 * this module is scrubbed of the strings the caller marks as secret before it
 * can reach a log line or the `email_error` column. An SMTP server that echoes
 * part of a rejected message back in its error must not put a password in our
 * database.
 */

import nodemailer, { type Transporter } from "nodemailer";

export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: MailAttachment[];
  /** Removed from any error text before it is returned or logged. */
  secrets?: string[];
}

export type MailResult = { ok: true; messageId: string } | { ok: false; error: string };

interface MailConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
  from: string;
}

// ── Resend ───────────────────────────────────────────────────────────────────

/** Who Resend sends as. The domain must be verified in Resend. */
export const RESEND_FROM = "Bombino Express <donotreply@bombinoexp.com>";
const RESEND_URL = "https://api.resend.com/emails";
/** A hung API must not hold an ops request open, same as the SMTP timeouts. */
const RESEND_TIMEOUT_MS = 20_000;

function resendKey(): string | null {
  const key = (process.env.RESEND_API_KEY ?? "").trim();
  return key || null;
}

async function sendViaResend(key: string, message: MailMessage, secrets: string[]): Promise<MailResult> {
  try {
    const res = await fetch(RESEND_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from: RESEND_FROM,
        to: message.to.split(",").map((s) => s.trim()).filter(Boolean),
        subject: message.subject,
        text: message.text,
        html: message.html,
        attachments: message.attachments?.map((a) => ({
          filename: a.filename,
          content: a.content.toString("base64"),
          content_type: a.contentType,
        })),
      }),
      signal: AbortSignal.timeout(RESEND_TIMEOUT_MS),
    });
    const body = (await res.json().catch(() => null)) as { id?: string; message?: string; name?: string } | null;
    if (res.ok && body?.id) return { ok: true, messageId: body.id };
    const raw = `Resend ${res.status}: ${body?.message ?? body?.name ?? res.statusText}`;
    return failed(message.to, raw, secrets);
  } catch (err) {
    const raw = err instanceof Error ? (err.name === "TimeoutError" ? "Resend timed out" : err.message) : String(err);
    return failed(message.to, raw, secrets);
  }
}

/** Scrub, trim and log a failure; the recipient only, never the body (the body is where the password is). */
function failed(to: string, raw: string, secrets: string[]): MailResult {
  const error = scrubSecrets(raw, secrets).slice(0, 500);
  console.error(`[mailer] send to ${to} failed: ${error}`);
  return { ok: false, error };
}

// ── SMTP ─────────────────────────────────────────────────────────────────────

/** The address in "Name <a@b.c>" or a bare "a@b.c"; empty when there is none. */
function addressIn(value: string): string {
  const m = value.match(/<([^>]+)>/) ?? value.match(/([^\s<>"]+@[^\s<>"]+)/);
  return m ? m[1].trim() : "";
}

/**
 * Bombino's own mailbox, the one the website sends from: Microsoft 365,
 * donotreply@bombinoexp.com. Used only when all four SMTP_CUSTOMER_* are set.
 */
function customerMailConfig(): MailConfig | null {
  const host = (process.env.SMTP_CUSTOMER_HOST ?? "").trim();
  const port = Number((process.env.SMTP_CUSTOMER_PORT ?? "").trim());
  const user = (process.env.SMTP_CUSTOMER_USER ?? "").trim();
  const pass = (process.env.SMTP_CUSTOMER_PASS ?? "").replace(/\s+/g, "");
  if (!host || !port || !user || !pass) return null;
  // Microsoft 365 sends only as the mailbox it logs in as.
  return { host, port, user, pass, from: `Bombino Express <${user}>` };
}

/**
 * Bombino's mailbox (SMTP_CUSTOMER_*) wins. Otherwise explicit SMTP_*, with a
 * Google app password filling in the rest.
 */
function mailConfig(): MailConfig | null {
  const customer = customerMailConfig();
  if (customer) return customer;
  const googlePass = (process.env.GOOGLE_APP_PASS || process.env.google_app_pass || "").replace(/\s+/g, "");
  const rawFrom = (process.env.MAIL_FROM ?? "").trim();
  // With a Google account the login is the From address, so either one names both.
  const user = (process.env.SMTP_USER ?? "").trim() || (googlePass ? addressIn(rawFrom) : "");
  const host = (process.env.SMTP_HOST ?? "").trim() || (googlePass ? "smtp.gmail.com" : "");
  const port = Number(process.env.SMTP_PORT || (googlePass && !process.env.SMTP_HOST ? "465" : "587"));
  const pass = process.env.SMTP_PASS || googlePass;
  // A bare address gets the brand as its display name, so inboxes show "Bombino Express".
  const from = rawFrom
    ? rawFrom.includes("<")
      ? rawFrom
      : `Bombino Express <${rawFrom}>`
    : user
      ? `Bombino Express <${user}>`
      : "";
  if (!host || !from) return null;
  // Gmail refuses every send without a login, so a half-set Google config is not configured.
  if (host === "smtp.gmail.com" && (!user || !pass)) return null;
  return { host, port, user, pass, from };
}

export function isMailerConfigured(): boolean {
  return resendKey() !== null || mailConfig() !== null;
}

/** For the console: who mail goes out as, or null when nothing can be sent. */
export function mailSender(): string | null {
  if (resendKey()) return RESEND_FROM;
  return mailConfig()?.from ?? null;
}

let transport: Transporter | null = null;

function getTransport(config: MailConfig): Transporter {
  if (transport) return transport;
  const { port } = config;
  transport = nodemailer.createTransport({
    host: config.host,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: config.user ? { user: config.user, pass: config.pass } : undefined,
    // A hung SMTP server must not hold an ops request open for minutes.
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  return transport;
}

/** Replace every secret in `text` with a marker. Longest first, so no secret leaves a fragment of another. */
export function scrubSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of [...secrets].filter((s) => s.length > 0).sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join("[redacted]");
  }
  return out;
}

export async function sendMail(message: MailMessage): Promise<MailResult> {
  const key = resendKey();
  // The API key is a secret too: an error must never echo it.
  if (key) return sendViaResend(key, message, [...(message.secrets ?? []), key]);
  const config = mailConfig();
  if (!config) return { ok: false, error: "not configured" };
  // The mail password is a secret too: an auth error must never echo it.
  const secrets = [...(message.secrets ?? []), config.pass];
  try {
    const info = await getTransport(config).sendMail({
      from: config.from,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      attachments: message.attachments,
    });
    return { ok: true, messageId: String(info.messageId ?? "") };
  } catch (err) {
    return failed(message.to, err instanceof Error ? err.message : String(err), secrets);
  }
}

/** Called once at boot. Loud only when account review is on and nothing can be sent. */
export function warnIfMailerMissing(): void {
  if (isMailerConfigured()) return;
  console.warn(
    [
      "",
      "  ############################################################",
      "  ##  Email is not configured.",
      "  ##  Approved customers will get no account email; ops can",
      "  ##  resend it once RESEND_API_KEY (or SMTP_CUSTOMER_*, or",
      "  ##  SMTP_USER + GOOGLE_APP_PASS) is set.",
      "  ############################################################",
      "",
    ].join("\n")
  );
}
