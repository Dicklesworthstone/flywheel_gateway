import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import {
  createConnection,
  createServer as createTcpServer,
  type Socket,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer } from "node:tls";
import nodemailer, {
  type SendMailOptions,
  type SMTPSentMessageInfo,
  type SMTPTransportOptions,
  type Transporter,
} from "nodemailer";
import { deliverNotificationEmail } from "../services/notification-email.service";

const SMTP_ENV = [
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_FROM",
  "SMTP_TLS_MODE",
  "SMTP_TLS_SERVERNAME",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP_CA_FILE",
  "SMTP_TIMEOUT_MS",
] as const;
const savedEnv = new Map<string, string | undefined>();
const input = {
  notificationId: "notif_smtp_test",
  to: "recipient@example.com",
  subject: "Agent needs attention",
  text: "Plain text body\nhttps://gateway.example.com/agents/1",
};

beforeEach(() => {
  for (const key of SMTP_ENV) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  process.env["SMTP_HOST"] = "smtp.example.com";
  process.env["SMTP_FROM"] = "gateway@example.com";
});

afterEach(() => {
  for (const key of SMTP_ENV) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe("Notification SMTP configuration and outcomes", () => {
  const factory: {
    createTransport: (
      options: SMTPTransportOptions,
    ) => Transporter<SMTPSentMessageInfo, SMTPTransportOptions>;
  } = nodemailer;
  let create: ReturnType<typeof spyOn<typeof factory, "createTransport">>;
  let options: SMTPTransportOptions;
  let messages: SendMailOptions[];
  let close: ReturnType<typeof mock>;
  let send: ReturnType<
    typeof mock<(message: SendMailOptions) => Promise<SMTPSentMessageInfo>>
  >;

  beforeEach(() => {
    messages = [];
    close = mock(() => {});
    send = mock(async (message: SendMailOptions) => {
      messages.push(message);
      return {
        messageId: String(message.messageId),
        envelope: { from: "gateway@example.com", to: [input.to] },
        accepted: [input.to],
        rejected: [],
        pending: [],
        response: "250 Message accepted",
        envelopeTime: 1,
        messageTime: 1,
        messageSize: 100,
      };
    });
    create = spyOn(factory, "createTransport").mockImplementation((config) => {
      options = config;
      return { sendMail: send, close } as unknown as Transporter<
        SMTPSentMessageInfo,
        SMTPTransportOptions
      >;
    });
  });

  afterEach(() => create.mockRestore());

  test("uses required STARTTLS, one server-owned envelope, bounded waits and a stable Message-ID", async () => {
    const first = await deliverNotificationEmail(input);
    const second = await deliverNotificationEmail(input);
    expect(first.ok).toBe(true);
    expect(second).toEqual(first);
    expect(options.host).toBe("smtp.example.com");
    expect(options.port).toBe(587);
    expect(options.secure).toBe(false);
    expect(options.requireTLS).toBe(true);
    expect(options.ignoreTLS).toBe(false);
    expect(options.tls).toEqual({
      servername: "smtp.example.com",
      rejectUnauthorized: true,
      minVersion: "TLSv1.2",
    });
    expect(options.connectionTimeout).toBe(5_000);
    expect(options.greetingTimeout).toBe(5_000);
    expect(options.dnsTimeout).toBe(5_000);
    expect(options.socketTimeout).toBe(10_000);
    expect(options.disableFileAccess).toBe(true);
    expect(options.disableUrlAccess).toBe(true);
    expect(options.logger).toBe(false);
    expect(options.debug).toBe(false);
    expect(messages[0]?.envelope).toEqual({
      from: "gateway@example.com",
      to: [input.to],
    });
    expect(messages[0]?.from).toEqual({
      name: "Flywheel Gateway",
      address: "gateway@example.com",
    });
    expect(messages[0]?.to).toEqual({ address: input.to });
    expect(messages[0]?.text).toBe(input.text);
    expect(messages[0]).not.toHaveProperty("html");
    expect(messages[0]).not.toHaveProperty("attachments");
    expect(messages[0]?.messageId).toBe(
      `<flywheel.${createHash("sha256").update(input.notificationId).digest("hex")}@example.com>`,
    );
    expect(close).toHaveBeenCalledTimes(2);
  });

  test("supports authenticated implicit TLS without taking routing or credentials from message content", async () => {
    process.env["SMTP_TLS_MODE"] = "implicit";
    process.env["SMTP_USER"] = "operator-user";
    process.env["SMTP_PASS"] = "operator-password";
    const result = await deliverNotificationEmail({
      ...input,
      text: "file:///etc/passwd\nhttps://attacker.example/payload",
    });
    expect(result.ok).toBe(true);
    expect(options.port).toBe(465);
    expect(options.secure).toBe(true);
    expect(options.auth).toEqual({
      user: "operator-user",
      pass: "operator-password",
    });
    expect(messages[0]?.text).toBe(
      "file:///etc/passwd\nhttps://attacker.example/payload",
    );
    expect(messages[0]?.disableFileAccess).toBe(true);
    expect(messages[0]?.disableUrlAccess).toBe(true);
  });

  test.each([
    "recipient@example.com,second@example.com",
    "Name <recipient@example.com>",
    "recipient@example.com\r\nBcc: second@example.com",
    "not-an-email",
  ])("rejects invalid or multiple recipients before opening transport: %s", async (to) => {
    const result = await deliverNotificationEmail({ ...input, to });
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(create).not.toHaveBeenCalled();
  });

  test("rejects header injection and invalid operator configuration before transport", async () => {
    expect(
      await deliverNotificationEmail({
        ...input,
        subject: "Notice\r\nBcc: second@example.com",
      }),
    ).toMatchObject({ ok: false, retryable: false });
    for (const [key, value] of [
      ["SMTP_TLS_MODE", "plaintext"],
      ["SMTP_HOST", "smtp.example.com/path"],
      ["SMTP_FROM", "two@example.com,three@example.com"],
      ["SMTP_TIMEOUT_MS", "30001"],
      ["SMTP_PORT", "465.5"],
    ]) {
      const previous = process.env[key!];
      process.env[key!] = value;
      expect(await deliverNotificationEmail(input)).toMatchObject({
        ok: false,
        retryable: false,
      });
      if (previous === undefined) delete process.env[key!];
      else process.env[key!] = previous;
    }
    process.env["SMTP_USER"] = "user-without-password";
    expect(await deliverNotificationEmail(input)).toMatchObject({
      ok: false,
      retryable: false,
    });
    expect(create).not.toHaveBeenCalled();
  });

  test("reports missing SMTP configuration clearly", async () => {
    delete process.env["SMTP_HOST"];
    expect(await deliverNotificationEmail(input)).toMatchObject({
      ok: false,
      retryable: false,
      error: expect.stringContaining("not configured"),
    });
    expect(create).not.toHaveBeenCalled();
  });

  test.each([
    { code: "EDNS" },
    { code: "ESOCKET", originalCode: "ECONNREFUSED" },
    { code: "ETIMEDOUT", timeoutType: "CONNECT_TIMEOUT" },
    { code: "EENVELOPE", responseCode: 450 },
  ])("retries failures known to precede acceptance: %j", async (details) => {
    send.mockRejectedValue(
      Object.assign(new Error("private server response"), details),
    );
    expect(await deliverNotificationEmail(input)).toMatchObject({
      ok: false,
      retryable: true,
    });
    expect(close).toHaveBeenCalledTimes(1);
  });

  test.each([
    { code: "EAUTH", responseCode: 535 },
    { code: "EENVELOPE", responseCode: 550 },
    { code: "ESOCKET", originalCode: "ERR_TLS_CERT_ALTNAME_INVALID" },
  ])("does not retry permanent failures or expose raw provider responses: %j", async (details) => {
    send.mockRejectedValue(
      Object.assign(
        new Error("secret-password recipient@example.com"),
        details,
      ),
    );
    const result = await deliverNotificationEmail(input);
    expect(result).toMatchObject({ ok: false, retryable: false });
    expect(JSON.stringify(result)).not.toContain("secret-password");
    expect(JSON.stringify(result)).not.toContain(input.to);
  });

  test("does not treat command=CONN as proof that SMTP DATA was not delivered", async () => {
    send.mockRejectedValue(
      Object.assign(new Error("closed after DATA"), {
        code: "ECONNECTION",
        command: "CONN",
      }),
    );
    expect(await deliverNotificationEmail(input)).toMatchObject({
      ok: false,
      retryable: false,
      error: expect.stringContaining("outcome unknown"),
    });
  });

  test("does not start an already cancelled send", async () => {
    const controller = new AbortController();
    controller.abort();
    expect(
      await deliverNotificationEmail({ ...input, signal: controller.signal }),
    ).toMatchObject({ ok: false, retryable: true });
    expect(create).not.toHaveBeenCalled();
  });

  test("the total deadline aborts the active send rather than leaving work running", async () => {
    process.env["SMTP_TIMEOUT_MS"] = "100";
    let aborted = false;
    send.mockImplementation(
      (message) =>
        new Promise((_resolve, reject) => {
          message.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(Object.assign(new Error("cancelled"), { code: "EABORT" }));
            },
            { once: true },
          );
        }),
    );
    const result = await deliverNotificationEmail(input);
    expect(aborted).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      retryable: false,
      error: expect.stringContaining("outcome unknown"),
    });
    expect(close).toHaveBeenCalledTimes(1);
  });
});

// Public test-only credentials for a local SMTP receiver; never application credentials.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgpHrwlRfaRuaYPnw6
qOibzML7PbLwbp3L2ygzVwFNM/ShRANCAASufg5RIEnzH2R6VQj77BS5sWdKZdzn
RdKunPRG0NvTdnnuBWMeKql8r+q7lnz484LqYa+hJLh/3GqV7WuS55ht
-----END PRIVATE KEY-----`;
const TEST_CERTIFICATE = `-----BEGIN CERTIFICATE-----
MIIBtDCCAVqgAwIBAgIUTYP/FIMVywaSl1RoWduLQyMq+lEwCgYIKoZIzj0EAwIw
HzEdMBsGA1UEAwwUcmVjZWl2ZXIuZXhhbXBsZS5jb20wHhcNMjYxMjAyMjI0MTIx
WhcNMzYxMTI5MjI0MTIxWjAfMR0wGwYDVQQDDBRyZWNlaXZlci5leGFtcGxlLmNv
bTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABK5+DlEgSfMfZHpVCPvsFLmxZ0pl
3OdF0q6c9EbQ29N2ee4FYx4qqXyv6ruWfPjzguphr6EkuH/capXta5LnmG2jdDBy
MB0GA1UdDgQWBBQ668DARhrjKjQUCIQIyPPSSfGlVTAfBgNVHSMEGDAWgBQ668DA
RhrjKjQUCIQIyPPSSfGlVTAPBgNVHRMBAf8EBTADAQH/MB8GA1UdEQQYMBaCFHJl
Y2VpdmVyLmV4YW1wbGUuY29tMAoGCCqGSM49BAMCA0gAMEUCIQDxbymnnDemdtoy
KjZ3B0dATB5jtbTh3mkQ/RhtergKHwIgF1aRSLAEORkUVWbGWVJSve2U7kmEmagL
Lk4hu7UuxGs=
-----END CERTIFICATE-----`;

async function localSmtp(
  mode: "implicit" | "no-starttls",
  outcome:
    | "accept"
    | "drop-after-data"
    | "hold-after-data"
    | "reject-recipient" = "accept",
  greeting = true,
) {
  const sockets = new Set<Socket>();
  const commands: string[] = [];
  const messages: string[] = [];
  let encrypted = false;
  let reportMessage: (message: string) => void = () => {};
  const receivedMessage = new Promise<string>((resolve) => {
    reportMessage = resolve;
  });

  function attach(socket: Socket, secure: boolean, greeting = true) {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    if (secure) encrypted = true;
    let buffer = "";
    let data = false;
    const receive = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (data) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          const message = buffer.slice(0, end);
          messages.push(message);
          reportMessage(message);
          buffer = buffer.slice(end + 5);
          data = false;
          if (outcome === "drop-after-data") {
            socket.end();
            return;
          }
          if (outcome === "hold-after-data") return;
          socket.write("250 2.0.0 Accepted locally\r\n");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const command = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        commands.push(command);
        if (command.startsWith("EHLO ") || command.startsWith("HELO ")) {
          socket.write("250 localhost\r\n");
        } else if (command === "STARTTLS") {
          socket.write("454 TLS unavailable\r\n");
        } else if (command.startsWith("MAIL FROM:")) {
          socket.write("250 Sender accepted\r\n");
        } else if (command.startsWith("RCPT TO:")) {
          socket.write(
            outcome === "reject-recipient"
              ? "550 Recipient rejected\r\n"
              : "250 Recipient accepted\r\n",
          );
        } else if (command === "DATA") {
          data = true;
          socket.write("354 End with a dot\r\n");
        } else if (command === "QUIT") {
          socket.end("221 Bye\r\n");
        } else {
          socket.write("500 Unexpected command\r\n");
        }
      }
    };
    socket.on("data", receive);
    if (greeting) socket.write("220 localhost ESMTP test fixture\r\n");
  }

  const server =
    mode === "implicit"
      ? createTlsServer({ key: TEST_KEY, cert: TEST_CERTIFICATE }, (socket) =>
          attach(socket, true, greeting),
        )
      : createTcpServer((socket) => attach(socket, false));
  server.on("tlsClientError", () => {});
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Local SMTP fixture did not bind");
  configureFixture(address.port, mode === "implicit" ? "implicit" : "starttls");
  return {
    port: address.port,
    commands,
    messages,
    receivedMessage,
    get encrypted() {
      return encrypted;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        for (const socket of sockets) socket.destroy();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function configureFixture(port: number, mode: "implicit" | "starttls") {
  const directory = mkdtempSync(join(tmpdir(), "flywheel-smtp-test-"));
  const certificatePath = join(directory, "ca.pem");
  writeFileSync(certificatePath, TEST_CERTIFICATE);
  process.env["SMTP_HOST"] = "127.0.0.1";
  process.env["SMTP_PORT"] = String(port);
  process.env["SMTP_TLS_MODE"] = mode;
  process.env["SMTP_TLS_SERVERNAME"] = "receiver.example.com";
  process.env["SMTP_CA_FILE"] = certificatePath;
  process.env["SMTP_TIMEOUT_MS"] = "2000";
}

/**
 * Bun 1.3.9 cannot upgrade an accepted server socket. Relay encrypted bytes to
 * a local TLS listener after STARTTLS, exercising the real client upgrade.
 */
async function localStarttlsSmtp() {
  const receiver = await localSmtp("implicit", "accept", false);
  const sockets = new Set<Socket>();
  const server = createTcpServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    const receive = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const command = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        receiver.commands.push(command);
        if (command.startsWith("EHLO ")) {
          socket.write("250-localhost\r\n250 STARTTLS\r\n");
        } else if (command === "STARTTLS") {
          socket.pause();
          socket.removeListener("data", receive);
          const relay = createConnection({
            host: "127.0.0.1",
            port: receiver.port,
          });
          sockets.add(relay);
          relay.on("error", () => socket.destroy());
          relay.on("close", () => sockets.delete(relay));
          relay.once("connect", () => {
            socket.write("220 Begin TLS\r\n");
            socket.pipe(relay);
            relay.pipe(socket);
            socket.resume();
          });
          return;
        } else {
          socket.write("530 STARTTLS required\r\n");
        }
      }
    };
    socket.on("data", receive);
    socket.write("220 localhost ESMTP test fixture\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("STARTTLS fixture did not bind");
  configureFixture(address.port, "starttls");
  const closeReceiver = receiver.close;
  receiver.close = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await closeReceiver();
  };
  return receiver;
}

describe("Native local SMTP transport", () => {
  test("delivers a durable outbox email and records the real SMTP acceptance", async () => {
    const service = await import("../services/notification.service");
    const previousKey = process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
    process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = "smtp-outbox-test-key";
    const server = await localStarttlsSmtp();
    const userId = "smtp-outbox-recipient";
    service.clearNotifications();
    service.clearPreferences();
    try {
      service.updatePreferences(userId, {
        channelConfig: { email: { address: input.to } },
      });
      const notification = await service.createNotification({
        type: "agent.error",
        category: "agents",
        priority: "high",
        title: input.subject,
        body: input.text,
        recipientId: userId,
        source: { type: "system" },
        forceChannels: ["email"],
      });
      expect(notification.deliveries?.email?.status).toBe("pending");
      expect(server.messages).toHaveLength(0);
      expect(await service.processNotificationWork()).toMatchObject({
        claimed: 1,
        sent: 1,
        failed: 0,
        retried: 0,
      });
      const receipt = service.getNotification(userId, notification.id);
      const messageId = `<flywheel.${createHash("sha256").update(notification.id).digest("hex")}@example.com>`;
      expect(receipt?.channelStatus?.email).toBe("sent");
      expect(receipt?.deliveries?.email).toMatchObject({
        status: "sent",
        attempts: 1,
        providerMessageId: messageId,
      });
      expect(server.encrypted).toBe(true);
      expect(server.messages).toHaveLength(1);
      const headers = server.messages[0]
        ?.split("\r\n\r\n", 1)[0]
        ?.replace(/\r\n[ \t]+/g, " ");
      expect(headers).toContain(`Message-ID: ${messageId}`);
      expect(server.messages[0]).toContain("Subject: Agent needs attention");
      expect((await service.processNotificationWork()).claimed).toBe(0);
      expect(server.messages).toHaveLength(1);
    } finally {
      await service.stopNotificationWorker();
      service.clearNotifications();
      service.clearPreferences();
      if (previousKey === undefined)
        delete process.env["ALERT_CHANNEL_ENCRYPTION_KEY"];
      else process.env["ALERT_CHANNEL_ENCRYPTION_KEY"] = previousKey;
      await server.close();
    }
  });

  test.each([
    "implicit",
    "starttls",
  ] as const)("delivers over certificate-verified %s TLS on Bun", async (mode) => {
    const server =
      mode === "starttls" ? await localStarttlsSmtp() : await localSmtp(mode);
    try {
      expect(await deliverNotificationEmail(input)).toMatchObject({
        ok: true,
        providerMessageId: expect.stringContaining("@example.com>"),
      });
      expect(server.encrypted).toBe(true);
      expect(server.messages).toHaveLength(1);
      expect(server.messages[0]).toContain("Subject: Agent needs attention");
      expect(
        server.commands.filter((line) => line.startsWith("MAIL FROM:")),
      ).toEqual(["MAIL FROM:<gateway@example.com>"]);
      expect(
        server.commands.filter((line) => line.startsWith("RCPT TO:")),
      ).toEqual(["RCPT TO:<recipient@example.com>"]);
    } finally {
      await server.close();
    }
  });

  test.each([
    "implicit",
    "starttls",
  ] as const)("rejects a certificate for a different SMTP hostname over %s", async (mode) => {
    const server =
      mode === "starttls" ? await localStarttlsSmtp() : await localSmtp(mode);
    process.env["SMTP_TLS_SERVERNAME"] = "wrong.example.com";
    try {
      expect(await deliverNotificationEmail(input)).toMatchObject({
        ok: false,
        retryable: false,
        error: expect.stringContaining("TLS"),
      });
      expect(server.messages).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  test.each([
    "implicit",
    "starttls",
  ] as const)("rejects an untrusted SMTP certificate over %s", async (mode) => {
    const server =
      mode === "starttls" ? await localStarttlsSmtp() : await localSmtp(mode);
    delete process.env["SMTP_CA_FILE"];
    try {
      expect(await deliverNotificationEmail(input)).toMatchObject({
        ok: false,
        retryable: false,
        error: expect.stringContaining("TLS"),
      });
      expect(server.messages).toHaveLength(0);
      expect(
        server.commands.some((line) => line.startsWith("MAIL FROM:")),
      ).toBe(false);
    } finally {
      await server.close();
    }
  });

  test("never falls back to plaintext when STARTTLS is unavailable", async () => {
    const server = await localSmtp("no-starttls");
    try {
      expect(await deliverNotificationEmail(input)).toMatchObject({
        ok: false,
      });
      expect(server.messages).toHaveLength(0);
      expect(
        server.commands.some((line) => line.startsWith("MAIL FROM:")),
      ).toBe(false);
    } finally {
      await server.close();
    }
  });

  test("surfaces a permanent recipient rejection", async () => {
    const server = await localSmtp("implicit", "reject-recipient");
    try {
      expect(await deliverNotificationEmail(input)).toMatchObject({
        ok: false,
        retryable: false,
      });
      expect(server.messages).toHaveLength(0);
    } finally {
      await server.close();
    }
  });

  test("marks a lost final SMTP acknowledgement as uncertain without retrying", async () => {
    const server = await localSmtp("implicit", "drop-after-data");
    try {
      expect(await deliverNotificationEmail(input)).toMatchObject({
        ok: false,
        retryable: false,
        error: expect.stringContaining("outcome unknown"),
      });
      expect(server.messages).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  test("caller cancellation closes a real SMTP send while its acknowledgement is pending", async () => {
    const server = await localSmtp("implicit", "hold-after-data");
    const controller = new AbortController();
    try {
      const sending = deliverNotificationEmail({
        ...input,
        signal: controller.signal,
      });
      await server.receivedMessage;
      controller.abort();
      expect(await sending).toMatchObject({
        ok: false,
        retryable: false,
        error: expect.stringContaining("outcome unknown"),
      });
      expect(server.messages).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});
