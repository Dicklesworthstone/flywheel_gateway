import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { authMiddleware } from "../../../../gateway/src/middleware/auth";
import { notifications } from "../../../../gateway/src/routes/notifications";
import {
  clearNotifications,
  clearPreferences,
  createNotification,
  getNotification,
  getNotifications,
  getPreferences,
} from "../../../../gateway/src/services/notification.service";
import {
  CurrentUserNotificationCenter,
  NotificationCenter,
} from "../../components/notifications/NotificationCenter";
import { WebSocketProvider } from "../../lib/websocket-context";
import { useUiStore } from "../../stores/ui";

try {
  GlobalRegistrator.register();
} catch {
  // Another web test may already have registered the DOM.
}
const { act, cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);

const gatewayRequire = createRequire(
  new URL("../../../../gateway/package.json", import.meta.url),
);
const { Hono } = gatewayRequire("hono") as {
  Hono: new () => typeof notifications;
};
const app = new Hono()
  .use("*", authMiddleware())
  .route("/api/notifications", notifications);
const originalFetch = globalThis.fetch;
const secret = "notification-browser-identity-secret";
const originalJwt = process.env["JWT_SECRET"];
const originalAdminKey = process.env["GATEWAY_ADMIN_KEY"];
let queryClient: QueryClient;
let actor = "user+private&workspace=own";
let isAdmin = false;
let authMode: "jwt" | "admin-key" | "local" = "jwt";
let requests: Array<{ url: URL; method: string }>;
let intercept: (
  url: URL,
  init?: RequestInit,
) => Response | undefined | Promise<Response | undefined>;

class NotificationSocket {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
}

function token() {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: actor,
      isAdmin,
      exp: Math.floor(Date.now() / 1000) + 60,
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

function renderCenter(explicitUserId?: string) {
  const socket = new NotificationSocket();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <WebSocketProvider
        url="ws://gateway.test/ws"
        __testCreateWebSocket={() => socket as unknown as WebSocket}
      >
        {explicitUserId ? (
          <NotificationCenter userId={explicitUserId} />
        ) : (
          <CurrentUserNotificationCenter />
        )}
      </WebSocketProvider>
    </QueryClientProvider>,
  );
  act(() => socket.open());
  return { ...view, socket };
}

beforeEach(() => {
  useUiStore.getState().setMockMode(false);
  clearNotifications();
  clearPreferences();
  actor = "user+private&workspace=own";
  isAdmin = false;
  authMode = "jwt";
  process.env["JWT_SECRET"] = secret;
  delete process.env["GATEWAY_ADMIN_KEY"];
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 0 },
      mutations: { retry: false },
    },
  });
  requests = [];
  intercept = () => undefined;
  globalThis.fetch = mock(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" || input instanceof URL
          ? String(input)
          : input.url,
        "http://gateway.test",
      );
      requests.push({ url, method: init?.method ?? "GET" });
      const intercepted = await intercept(url, init);
      if (intercepted) return intercepted;
      const headers = new Headers(init?.headers);
      if (authMode !== "local")
        headers.set(
          "Authorization",
          `Bearer ${authMode === "admin-key" ? "browser-admin-key" : token()}`,
        );
      return app.request(url.toString(), { ...init, headers });
    },
  ) as unknown as typeof fetch;
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  clearNotifications();
  clearPreferences();
  globalThis.fetch = originalFetch;
  if (originalJwt === undefined) delete process.env["JWT_SECRET"];
  else process.env["JWT_SECRET"] = originalJwt;
  if (originalAdminKey === undefined) delete process.env["GATEWAY_ADMIN_KEY"];
  else process.env["GATEWAY_ADMIN_KEY"] = originalAdminKey;
});

describe("Authenticated notification workflows", () => {
  test("loads the verified inbox, subscribes to its updates and scopes read, preferences and test delivery", async () => {
    const own = await createNotification({
      type: "agent.completed",
      category: "agents",
      priority: "normal",
      title: "Your agent finished",
      body: "The assigned task is ready.",
      recipientId: actor,
      source: { type: "agent" },
      forceChannels: ["in_app"],
    });
    await createNotification({
      type: "agent.completed",
      category: "agents",
      priority: "normal",
      title: "Default inbox only",
      body: "Another recipient's work.",
      recipientId: "default",
      source: { type: "agent" },
      forceChannels: ["in_app"],
    });
    const view = renderCenter();
    fireEvent.click(await view.findByRole("button", { name: "Notifications" }));
    fireEvent.click(await view.findByText("Your agent finished"));
    await waitFor(() =>
      expect(getNotification(actor, own.id)?.status).toBe("read"),
    );
    expect(view.queryByText("Default inbox only")).toBeNull();
    expect(view.socket.sent.map((data) => JSON.parse(data))).toContainEqual({
      type: "subscribe",
      channel: `user:notifications:${actor}`,
    });

    fireEvent.click(
      view.getByRole("button", { name: "Notification preferences" }),
    );
    fireEvent.click(
      await view.findByRole("switch", { name: "Enable agents notifications" }),
    );
    await waitFor(() =>
      expect(getPreferences(actor).categories.agents.enabled).toBe(false),
    );
    expect(getPreferences("default").categories.agents.enabled).toBe(true);
    fireEvent.click(
      await view.findByRole("button", { name: "Back to notifications" }),
    );
    fireEvent.click(await view.findByRole("button", { name: "+ Test Note" }));
    await waitFor(() =>
      expect(
        getNotifications({ recipientId: actor }).notifications.some(
          (entry) => entry.type === "test",
        ),
      ).toBe(true),
    );

    expect(
      requests.some(
        ({ url, method }) =>
          url.pathname === "/api/notifications" && method === "POST",
      ),
    ).toBe(false);
    for (const { url } of requests) {
      const requested =
        url.searchParams.get("recipient_id") ?? url.searchParams.get("user_id");
      if (requested !== null) expect(requested).toBe(actor);
    }
    expect(requests[0]?.url.pathname).toBe("/api/notifications/preferences");
    expect(requests[0]?.url.search).toBe("");
  });

  for (const mode of ["local", "admin-key"] as const) {
    test(`keeps the local default inbox available in ${mode} mode`, async () => {
      authMode = mode;
      delete process.env["JWT_SECRET"];
      if (mode === "admin-key")
        process.env["GATEWAY_ADMIN_KEY"] = "browser-admin-key";
      const view = renderCenter();
      fireEvent.click(
        await view.findByRole("button", { name: "Notifications" }),
      );
      await waitFor(() =>
        expect(view.socket.sent.map((data) => JSON.parse(data))).toContainEqual(
          { type: "subscribe", channel: "user:notifications:default" },
        ),
      );
      fireEvent.click(view.getByRole("button", { name: "+ Test Note" }));
      await waitFor(() =>
        expect(
          getNotifications({ recipientId: "default" }).notifications,
        ).toHaveLength(1),
      );
    });
  }

  test("an operator can still inspect an explicitly selected recipient", async () => {
    isAdmin = true;
    const view = renderCenter("selected-recipient");
    fireEvent.click(view.getByRole("button", { name: "Notifications" }));
    fireEvent.click(view.getByRole("button", { name: "+ Test Note" }));
    await waitFor(() =>
      expect(
        getNotifications({ recipientId: "selected-recipient" }).notifications,
      ).toHaveLength(1),
    );
    expect(getNotifications({ recipientId: actor }).notifications).toHaveLength(
      0,
    );
  });

  for (const status of [401, 403, 500, 200]) {
    test(`does not guess an inbox when identity discovery returns ${status}`, async () => {
      intercept = () =>
        status === 200
          ? Response.json({ data: { userId: "" } })
          : Response.json(
              { error: { message: "Notification access unavailable" } },
              { status },
            );
      const view = renderCenter();
      await view.findByRole("button", { name: "Retry notifications" });
      expect(requests).toHaveLength(1);
      expect(view.queryByRole("button", { name: "Notifications" })).toBeNull();
      expect(
        view.socket.sent
          .map((data) => JSON.parse(data))
          .some((frame) => frame.type === "subscribe"),
      ).toBe(false);
      intercept = () => undefined;
      fireEvent.click(
        view.getByRole("button", { name: "Retry notifications" }),
      );
      await view.findByRole("button", { name: "Notifications" });
    });
  }

  test("serializes preference edits until the current write and refresh finish", async () => {
    const view = renderCenter();
    fireEvent.click(await view.findByRole("button", { name: "Notifications" }));
    fireEvent.click(
      view.getByRole("button", { name: "Notification preferences" }),
    );
    const enabled = await view.findByRole("switch", {
      name: "Enable notifications",
    });
    const agents = view.getByRole("switch", {
      name: "Enable agents notifications",
    });
    let release!: (response: Response) => void;
    intercept = (url, init) =>
      url.pathname.endsWith("/preferences") && init?.method === "PUT"
        ? new Promise<Response>((resolve) => {
            release = resolve;
          })
        : undefined;
    act(() => {
      fireEvent.click(enabled);
      fireEvent.click(agents);
    });
    await waitFor(() =>
      expect(requests.filter(({ method }) => method === "PUT")).toHaveLength(1),
    );
    expect(
      (
        view.getByRole("switch", {
          name: "Enable notifications",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    await act(async () =>
      release(
        Response.json(
          { error: { message: "First save failed" } },
          { status: 503 },
        ),
      ),
    );
    await view.findByText("First save failed");
    expect(
      view
        .getByRole("switch", { name: "Enable notifications" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    intercept = () => undefined;
    fireEvent.click(
      view.getByRole("switch", { name: "Enable agents notifications" }),
    );
    await waitFor(() =>
      expect(getPreferences(actor).categories.agents.enabled).toBe(false),
    );
    expect(getPreferences(actor).enabled).toBe(true);
    expect(requests.filter(({ method }) => method === "PUT")).toHaveLength(2);
  });

  test("rolls back failed preference edits and displays delivery errors", async () => {
    const view = renderCenter();
    fireEvent.click(await view.findByRole("button", { name: "Notifications" }));
    fireEvent.click(
      view.getByRole("button", { name: "Notification preferences" }),
    );
    const toggle = await view.findByRole("switch", {
      name: "Enable notifications",
    });
    intercept = (url, init) =>
      url.pathname.endsWith("/preferences") && init?.method === "PUT"
        ? Response.json(
            { error: { message: "Preference write failed" } },
            { status: 503 },
          )
        : undefined;
    fireEvent.click(toggle);
    await view.findByText("Preference write failed");
    expect(
      view
        .getByRole("switch", { name: "Enable notifications" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(getPreferences(actor).enabled).toBe(true);
    fireEvent.click(
      view.getByRole("button", { name: "Back to notifications" }),
    );
    intercept = (url) =>
      url.pathname.endsWith("/test")
        ? Response.json(
            { error: { message: "Test delivery failed" } },
            { status: 503 },
          )
        : undefined;
    fireEvent.click(view.getByRole("button", { name: "+ Test Note" }));
    await view.findByText("Test delivery failed");
    expect(getNotifications({ recipientId: actor }).notifications).toHaveLength(
      0,
    );
  });
});
