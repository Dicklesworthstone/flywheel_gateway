/** SMTP submission for notification deliveries, configured only by the operator. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import nodemailer, {
  type SMTPSentMessageInfo,
  type SMTPTransportOptions,
  type Transporter,
} from "nodemailer";
import { z } from "zod";
import type { NotificationDeliveryResult } from "../models/notification";

export interface NotificationEmailInput {
  notificationId: string;
  to: string;
  subject: string;
  text: string;
  signal?: AbortSignal;
}

const mailboxSchema = z.string().max(320).email();
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;

function hasHeaderControls(value: string): boolean {
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

class EmailConfigurationError extends Error {}

interface EmailConfiguration {
  from: string;
  timeoutMs: number;
  options: SMTPTransportOptions;
}

function fail(error: string, retryable = false): NotificationDeliveryResult {
  return { ok: false, retryable, error };
}

function smtpHost(value: string, field: string): string {
  const host = value.trim().replace(/^\[(.*)\]$/, "$1");
  if (isIP(host)) return host;
  if (/[\s/@#?\\:]/.test(host)) {
    throw new EmailConfigurationError(
      `${field} must be a hostname or IP address`,
    );
  }
  const ascii = domainToASCII(host).replace(/\.$/, "");
  if (
    !ascii ||
    ascii.length > 253 ||
    !ascii
      .split(".")
      .every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
  ) {
    throw new EmailConfigurationError(
      `${field} must be a hostname or IP address`,
    );
  }
  return ascii;
}

function integerSetting(
  value: string | undefined,
  fallback: number,
  field: string,
  min: number,
  max: number,
): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = /^\d+$/.test(value.trim()) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new EmailConfigurationError(
      `${field} must be an integer from ${min} to ${max}`,
    );
  }
  return parsed;
}

function emailConfiguration(): EmailConfiguration {
  const env = process.env;
  const hostValue = env["SMTP_HOST"];
  const from = env["SMTP_FROM"]?.trim();
  if (!hostValue?.trim() || !from) {
    throw new EmailConfigurationError(
      "Email delivery is not configured: SMTP_HOST and SMTP_FROM are required",
    );
  }
  if (hasHeaderControls(from) || !mailboxSchema.safeParse(from).success) {
    throw new EmailConfigurationError("SMTP_FROM must be one email address");
  }

  const host = smtpHost(hostValue, "SMTP_HOST");
  const mode = env["SMTP_TLS_MODE"]?.trim() || "starttls";
  if (mode !== "implicit" && mode !== "starttls") {
    throw new EmailConfigurationError(
      "SMTP_TLS_MODE must be implicit or starttls",
    );
  }
  const port = integerSetting(
    env["SMTP_PORT"],
    mode === "implicit" ? 465 : 587,
    "SMTP_PORT",
    1,
    65_535,
  );
  const timeoutMs = integerSetting(
    env["SMTP_TIMEOUT_MS"],
    DEFAULT_TIMEOUT_MS,
    "SMTP_TIMEOUT_MS",
    100,
    MAX_TIMEOUT_MS,
  );
  const setupTimeoutMs = Math.floor(timeoutMs / 2);
  const servername = env["SMTP_TLS_SERVERNAME"]?.trim()
    ? smtpHost(env["SMTP_TLS_SERVERNAME"], "SMTP_TLS_SERVERNAME")
    : host;
  const user = env["SMTP_USER"];
  const pass = env["SMTP_PASS"];
  if (Boolean(user) !== Boolean(pass)) {
    throw new EmailConfigurationError(
      "SMTP_USER and SMTP_PASS must be configured together",
    );
  }
  let ca: Buffer | undefined;
  if (env["SMTP_CA_FILE"]?.trim()) {
    try {
      ca = readFileSync(env["SMTP_CA_FILE"]);
    } catch {
      throw new EmailConfigurationError(
        "Unable to read the configured SMTP_CA_FILE",
      );
    }
  }

  return {
    from,
    timeoutMs,
    options: {
      host,
      port,
      secure: mode === "implicit",
      requireTLS: mode === "starttls",
      ignoreTLS: false,
      pool: false,
      ...(user && pass ? { auth: { user, pass } } : {}),
      tls: {
        servername,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
        ...(ca ? { ca } : {}),
      },
      connectionTimeout: setupTimeoutMs,
      greetingTimeout: setupTimeoutMs,
      socketTimeout: timeoutMs,
      dnsTimeout: setupTimeoutMs,
      disableFileAccess: true,
      disableUrlAccess: true,
      logger: false,
      debug: false,
      transactionLog: false,
    },
  };
}

/** Never persist a raw SMTP response: it can contain credentials or recipient data. */
function deliveryFailure(error: unknown): NotificationDeliveryResult {
  if (error instanceof EmailConfigurationError) return fail(error.message);
  const details =
    error !== null && typeof error === "object"
      ? (error as Record<string, unknown>)
      : {};
  const code = typeof details["code"] === "string" ? details["code"] : "";
  const originalCode =
    typeof details["originalCode"] === "string" ? details["originalCode"] : "";
  const responseCode =
    typeof details["responseCode"] === "number" ? details["responseCode"] : 0;

  // An explicit negative SMTP reply means the server did not accept this message.
  if (responseCode >= 400 && responseCode < 500) {
    return fail("SMTP server temporarily refused email delivery", true);
  }
  if (code === "EAUTH" || code === "ENOAUTH" || code === "EOAUTH2") {
    return fail("SMTP authentication failed; check the server credentials");
  }
  if (
    code === "ETLS" ||
    code === "EREQUIRETLS" ||
    /CERT|TLS|SSL/.test(originalCode) ||
    /CERT|TLS|SSL/.test(code)
  ) {
    return fail("SMTP TLS verification or required encryption failed");
  }
  if (code === "ECONFIG" || code === "EFILEACCESS" || code === "EURLACCESS") {
    return fail("SMTP configuration or message content was rejected");
  }
  if (responseCode >= 500 && responseCode < 600) {
    return fail("SMTP server permanently rejected email delivery");
  }
  if (
    code === "EENVELOPE" ||
    code === "EMESSAGE" ||
    code === "EMAXRECIPIENTS"
  ) {
    return fail("SMTP server rejected the email recipient or message");
  }

  const beforeConnection = new Set([
    "EDNS",
    "ECONNREFUSED",
    "ENETUNREACH",
    "EHOSTUNREACH",
    "ENOTFOUND",
    "EAI_AGAIN",
  ]);
  if (
    beforeConnection.has(code) ||
    beforeConnection.has(originalCode) ||
    (code === "ETIMEDOUT" &&
      ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"].includes(
        String(details["timeoutType"]),
      ))
  ) {
    return fail(
      "SMTP connection could not be established; delivery will be retried",
      true,
    );
  }

  // Nodemailer can report command=CONN even after DATA. A stable Message-ID does
  // not make SMTP idempotent, so never automatically repeat an ambiguous send.
  return fail(
    "Email delivery outcome unknown; the recipient may have received it. Automatic retry was suppressed",
  );
}

/** Submit one plain-text message. An accepted SMTP submission is not an inbox receipt. */
export async function deliverNotificationEmail(
  input: NotificationEmailInput,
): Promise<NotificationDeliveryResult> {
  if (input.signal?.aborted) {
    return fail("Email delivery cancelled before SMTP submission", true);
  }
  if (
    hasHeaderControls(input.to) ||
    !mailboxSchema.safeParse(input.to).success
  ) {
    return fail("Email recipient must be one valid email address");
  }
  if (hasHeaderControls(input.subject) || !input.subject.trim()) {
    return fail(
      "Email subject must be nonempty and contain no header control characters",
    );
  }
  if (!input.notificationId || typeof input.text !== "string") {
    return fail(
      "Notification identity and plain-text email content are required",
    );
  }

  let transport:
    | Transporter<SMTPSentMessageInfo, SMTPTransportOptions>
    | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const config = emailConfiguration();
    const controller = new AbortController();
    timeout = setTimeout(
      () => controller.abort(new Error("SMTP delivery deadline reached")),
      config.timeoutMs,
    );
    const signal = input.signal
      ? AbortSignal.any([input.signal, controller.signal])
      : controller.signal;
    if (signal.aborted)
      return fail("Email delivery cancelled before SMTP submission", true);
    const identity = createHash("sha256")
      .update(input.notificationId)
      .digest("hex");
    const domain = config.from.slice(config.from.lastIndexOf("@") + 1);
    const messageId = `<flywheel.${identity}@${domain}>`;
    transport = nodemailer.createTransport(config.options);
    const result = await transport.sendMail({
      from: { name: "Flywheel Gateway", address: config.from },
      to: { address: input.to },
      envelope: { from: config.from, to: [input.to] },
      subject: input.subject,
      text: input.text,
      messageId,
      headers: { "X-Flywheel-Notification-Id": identity },
      disableFileAccess: true,
      disableUrlAccess: true,
      signal,
    });
    if (result.accepted.length !== 1 || result.rejected.length !== 0) {
      return fail("SMTP server did not accept the notification recipient");
    }
    return { ok: true, providerMessageId: result.messageId || messageId };
  } catch (error) {
    return deliveryFailure(error);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
    transport?.close();
  }
}
