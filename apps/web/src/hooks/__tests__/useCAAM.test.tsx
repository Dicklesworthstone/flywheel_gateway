import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { OnboardingWizard } from "../../components/caam/OnboardingWizard";
import { useUiStore } from "../../stores/ui";
import {
  type AccountProfile,
  useDeviceCodeFlow,
  usePool,
  useProfiles,
  useVerifyProfile,
} from "../useCAAM";

try {
  GlobalRegistrator.register();
} catch {
  // Another DOM test may have registered the environment already.
}

// React DOM detects supported input events during initialization. Register the
// DOM first so typing into the real wizard exercises React's change handler.
const { act, cleanup, fireEvent, render, renderHook, waitFor } = await import(
  "@testing-library/react"
);
const { AccountsPage } = await import("../../pages/Accounts");

const originalFetch = globalThis.fetch;
const challenge = {
  provider: "codex",
  profileId: "profile-work",
  mode: "oauth_browser",
  instructions:
    "Authenticate the named profile in the workspace, then verify it.",
};
const verifiedProfile = {
  id: "profile-work",
  provider: "codex",
  status: "verified",
  artifacts: { authFilesPresent: true },
};

beforeEach(() => {
  useUiStore.getState().setMockMode(false);
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

function replaceFetch(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
) {
  const fetch = mock(handler);
  globalThis.fetch = fetch as unknown as typeof globalThis.fetch;
  return fetch;
}

describe("CAAM login flow", () => {
  test("isolated profile registration verifies the selected identity without global activation", async () => {
    const profile: AccountProfile = {
      id: "profile-isolated",
      workspaceId: "local-workspace",
      provider: "claude",
      name: "work",
      authMode: "oauth_browser",
      credentialSource: "isolated",
      status: "unlinked",
      artifacts: { authFilesPresent: false },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    let saved = false;
    const calls: { url: string; body: unknown }[] = [];
    replaceFetch(async (input, init) => {
      const url = String(input);
      if (init?.method === "POST")
        calls.push({
          url,
          body: init.body ? JSON.parse(String(init.body)) : null,
        });
      if (url === "/api/accounts/profiles" && init?.method === "POST") {
        saved = true;
        return Response.json({ data: profile }, { status: 201 });
      }
      if (url === "/api/accounts/profiles/profile-isolated/verify") {
        return Response.json({
          data: {
            profile: {
              ...profile,
              status: "verified",
              artifacts: { authFilesPresent: true },
            },
          },
        });
      }
      if (url.startsWith("/api/accounts/profiles"))
        return Response.json({ data: saved ? [profile] : [] });
      return Response.json({ data: null });
    });
    const view = render(<AccountsPage />);
    fireEvent.change(view.getByLabelText("Account workspace ID"), {
      target: { value: "local-workspace" },
    });
    fireEvent.change(view.getByLabelText("Isolated Claude profile name"), {
      target: { value: "work" },
    });
    fireEvent.click(view.getByRole("button", { name: "Register and verify" }));
    await waitFor(() =>
      expect(view.getByRole("status").textContent).toContain(
        "work is verified",
      ),
    );
    expect(calls).toEqual([
      {
        url: "/api/accounts/profiles",
        body: {
          workspaceId: "local-workspace",
          provider: "claude",
          name: "work",
          authMode: "oauth_browser",
          credentialSource: "isolated",
        },
      },
      { url: "/api/accounts/profiles/profile-isolated/verify", body: null },
    ]);
  });

  test("verification rejects a success response for a different account", async () => {
    replaceFetch(async () =>
      Response.json({
        data: { profile: { id: "other-account", status: "verified" } },
      }),
    );
    const { result } = renderHook(() => useVerifyProfile());
    await act(async () => {
      await expect(result.current.verify("selected-account")).rejects.toThrow(
        "did not verify the selected profile",
      );
    });
    expect(result.current.error?.message).toContain("selected profile");
  });

  test("preserves the existing profile and selected mode without fabricating a code, URL, or expiry", async () => {
    const fetch = replaceFetch(async () =>
      Response.json({ data: { challenge } }),
    );
    const { result } = renderHook(() => useDeviceCodeFlow());
    await act(async () => {
      await result.current.start("codex", "workspace-one", {
        profileId: "profile-work",
        name: "Work account",
        mode: "oauth_browser",
      });
    });
    expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body))).toEqual({
      workspaceId: "workspace-one",
      profileId: "profile-work",
      name: "Work account",
      mode: "oauth_browser",
    });
    expect(result.current.status).toBe("awaiting_user");
    expect(result.current.challenge?.instructions).toBe(challenge.instructions);
    expect(result.current.challenge?.userCode).toBeUndefined();
    expect(result.current.challenge?.verificationUrl).toBeUndefined();
    expect(result.current.challenge?.expiresInSeconds).toBeUndefined();
    expect(result.current.remainingSeconds).toBe(0);
  });

  test("uses a provider challenge returned by the server", async () => {
    replaceFetch(async () =>
      Response.json({
        data: {
          challenge: {
            ...challenge,
            mode: "device_code",
            userCode: "ACTUAL-CODE",
            verificationUrl: "https://login.example.test/device",
            expiresInSeconds: 300,
          },
        },
      }),
    );
    const { result } = renderHook(() => useDeviceCodeFlow());
    await act(async () => {
      await result.current.start("codex");
    });
    expect(result.current.challenge?.userCode).toBe("ACTUAL-CODE");
    expect(result.current.challenge?.verificationUrl).toBe(
      "https://login.example.test/device",
    );
    expect(result.current.remainingSeconds).toBe(300);
  });

  test.each([
    { ...challenge, profileId: "unrelated-profile" },
    { ...challenge, provider: "claude" },
    { ...challenge, mode: "api_key" },
    { ...challenge, profileId: "  " },
  ])("rejects a start challenge that changes the selected account: %j", async (returnedChallenge) => {
    const fetch = replaceFetch(async () =>
      Response.json({ data: { challenge: returnedChallenge } }),
    );
    const { result } = renderHook(() => useDeviceCodeFlow());
    await act(async () => {
      await result.current.start("codex", "workspace-one", {
        profileId: "profile-work",
        mode: "oauth_browser",
      });
    });
    expect(result.current.status).toBe("error");
    expect(result.current.error?.message).toContain(
      "does not match the selected account",
    );
    expect(result.current.challenge).toBeNull();
    await act(async () => {
      await result.current.complete();
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("completion requires a verified response for the same profile", async () => {
    replaceFetch(async (input) =>
      Response.json({
        data: String(input).endsWith("/complete")
          ? { profile: verifiedProfile }
          : { challenge },
      }),
    );
    const { result } = renderHook(() => useDeviceCodeFlow());
    await act(async () => {
      await result.current.start("codex");
    });
    await act(async () => {
      await result.current.complete();
    });
    expect(result.current.status).toBe("success");
  });

  test.each([
    { ...verifiedProfile, status: "unlinked" },
    { ...verifiedProfile, id: "unrelated-profile" },
    { ...verifiedProfile, artifacts: { authFilesPresent: false } },
    {
      ...verifiedProfile,
      status: "cooldown",
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
    },
    {
      ...verifiedProfile,
      status: "cooldown",
      lastVerifiedAt: "invalid",
      cooldownUntil: new Date(Date.now() + 60_000).toISOString(),
    },
    {
      ...verifiedProfile,
      status: "cooldown",
      lastVerifiedAt: new Date().toISOString(),
      cooldownUntil: "invalid",
    },
  ])("does not report success for an unverified or mismatched profile: %j", async (profile) => {
    replaceFetch(async (input) =>
      Response.json({
        data: String(input).endsWith("/complete") ? { profile } : { challenge },
      }),
    );
    const { result } = renderHook(() => useDeviceCodeFlow());
    await act(async () => {
      await result.current.start("codex");
    });
    await act(async () => {
      await result.current.complete();
    });
    expect(result.current.status).toBe("error");
    expect(result.current.error?.message).toContain("has not been verified");
  });

  test("surfaces verification errors and retries the same profile", async () => {
    const fetch = replaceFetch(async (input) =>
      String(input).endsWith("/complete")
        ? Response.json(
            { error: { message: "CAAM is unavailable" } },
            { status: 503 },
          )
        : Response.json({ data: { challenge } }),
    );
    const { result } = renderHook(() => useDeviceCodeFlow());
    await act(async () => {
      await result.current.start("codex", "ws", {
        name: "work",
        mode: "oauth_browser",
      });
    });
    await act(async () => {
      await result.current.complete();
    });
    expect(result.current.status).toBe("error");
    expect(result.current.error?.message).toBe("CAAM is unavailable");
    await act(async () => {
      result.current.retry();
    });
    expect(JSON.parse(String(fetch.mock.calls.at(-1)?.[1]?.body))).toEqual({
      workspaceId: "ws",
      name: "work",
      mode: "oauth_browser",
      profileId: "profile-work",
    });
  });

  test("a late start response cannot resurrect a cancelled login", async () => {
    let resolveResponse!: (response: Response) => void;
    replaceFetch(
      () =>
        new Promise((resolve) => {
          resolveResponse = resolve;
        }),
    );
    const { result } = renderHook(() => useDeviceCodeFlow());
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.start("codex");
    });
    act(() => {
      result.current.cancel();
    });
    await act(async () => {
      resolveResponse(Response.json({ data: { challenge } }));
      await pending;
    });
    expect(result.current.status).toBe("cancelled");
    expect(result.current.challenge).toBeNull();
  });
});

describe("CAAM account queries", () => {
  test("freshly allocated fallback data does not cause live profile and pool fetch loops", async () => {
    const fetch = replaceFetch(async (input) =>
      Response.json({ data: String(input).includes("/profiles") ? [] : {} }),
    );
    const { result, rerender } = renderHook(() => ({
      profiles: useProfiles({ provider: "codex" }),
      pool: usePool("codex"),
    }));
    await act(async () => {});
    expect(result.current.profiles.isLoading).toBe(false);
    expect(result.current.pool.isLoading).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      rerender();
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

test("the onboarding wizard creates one named profile and reuses it with the chosen mode after cancellation", async () => {
  const fetch = replaceFetch(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/profiles") && init?.method === "POST") {
      return Response.json({
        data: { ...verifiedProfile, status: "unlinked" },
      });
    }
    if (url.endsWith("/login/start"))
      return Response.json({ data: { challenge } });
    if (url.includes("/byoa-status")) {
      return Response.json({
        data: {
          ready: false,
          verifiedProviders: [],
          missingProviders: ["codex"],
        },
      });
    }
    return Response.json({ data: [] });
  });
  const view = render(
    <OnboardingWizard initialProvider="codex" workspaceId="workspace-one" />,
  );
  fireEvent.change(view.getByLabelText("Profile Name"), {
    target: { value: "Selected account" },
  });
  fireEvent.click(view.getByRole("button", { name: /Browser OAuth/ }));
  fireEvent.click(view.getByRole("button", { name: "Continue" }));
  fireEvent.click(view.getByRole("button", { name: "Start Authentication" }));
  await waitFor(() =>
    expect(view.getByText(challenge.instructions)).toBeDefined(),
  );
  expect(view.queryByText("CHECK-TERMINAL")).toBeNull();
  expect(view.queryByRole("button", { name: "Open URL" })).toBeNull();
  expect(view.queryByText("Time remaining")).toBeNull();

  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  fireEvent.click(view.getByRole("button", { name: "Start Authentication" }));
  await waitFor(() =>
    expect(view.getByText(challenge.instructions)).toBeDefined(),
  );

  const creates = fetch.mock.calls.filter(
    ([url, init]) =>
      String(url).endsWith("/profiles") && init?.method === "POST",
  );
  expect(creates).toHaveLength(1);
  expect(JSON.parse(String(creates[0]?.[1]?.body))).toEqual({
    workspaceId: "workspace-one",
    provider: "codex",
    name: "Selected account",
    authMode: "oauth_browser",
  });
  const starts = fetch.mock.calls.filter(([url]) =>
    String(url).endsWith("/login/start"),
  );
  expect(starts).toHaveLength(2);
  for (const [, init] of starts) {
    expect(JSON.parse(String(init?.body))).toEqual({
      workspaceId: "workspace-one",
      profileId: "profile-work",
      mode: "oauth_browser",
      name: "Selected account",
    });
  }
});

test("reauthentication keeps the saved identity through cancellation and preserves a verified cooldown", async () => {
  const existingProfile: AccountProfile = {
    id: "existing-api-account",
    workspaceId: "workspace-production",
    provider: "codex",
    name: "Production account",
    authMode: "api_key",
    status: "error",
    artifacts: { authFilesPresent: true },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const cooldownUntil = new Date(Date.now() + 15 * 60_000).toISOString();
  const loginChallenge = {
    ...challenge,
    profileId: existingProfile.id,
    mode: existingProfile.authMode,
    instructions:
      "Update the saved Production account credential in workspace-production.",
  };
  const fetch = replaceFetch(async (input) => {
    const url = String(input);
    if (url.endsWith("/login/start"))
      return Response.json({ data: { challenge: loginChallenge } });
    if (url.endsWith("/login/complete")) {
      return Response.json({
        data: {
          profile: {
            ...existingProfile,
            status: "cooldown",
            lastVerifiedAt: new Date().toISOString(),
            cooldownUntil,
          },
        },
      });
    }
    if (url.includes("/byoa-status"))
      return Response.json({ data: { ready: false, verifiedProviders: [] } });
    return Response.json({ data: [] });
  });
  const view = render(
    <OnboardingWizard
      existingProfile={existingProfile}
      initialProvider="claude"
      workspaceId="different-workspace"
    />,
  );
  expect(
    view.getByRole("heading", { name: "Re-authenticate Account" }),
  ).toBeDefined();
  expect(view.getByText(existingProfile.name)).toBeDefined();
  expect(view.getByText(existingProfile.workspaceId)).toBeDefined();
  expect(view.queryByLabelText("Profile Name")).toBeNull();
  expect(view.queryByRole("button", { name: "Back" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Start Authentication" }));
  await waitFor(() =>
    expect(view.getByText(loginChallenge.instructions)).toBeDefined(),
  );
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  fireEvent.click(view.getByRole("button", { name: "Start Authentication" }));
  await waitFor(() =>
    expect(view.getByText(loginChallenge.instructions)).toBeDefined(),
  );
  fireEvent.click(view.getByRole("button", { name: "I completed login" }));
  await waitFor(() =>
    expect(
      view.getByRole("heading", { name: "Credentials Verified" }),
    ).toBeDefined(),
  );
  expect(
    view.getByText(/Verification does not end the cooldown/),
  ).toBeDefined();
  fireEvent.click(view.getByRole("button", { name: "Continue" }));
  expect(
    view.getByRole("heading", {
      name: "Account Re-authenticated Successfully!",
    }),
  ).toBeDefined();
  expect(
    view.getByText(/remains unavailable until its existing cooldown ends/),
  ).toBeDefined();
  const starts = fetch.mock.calls.filter(([url]) =>
    String(url).endsWith("/login/start"),
  );
  expect(starts).toHaveLength(2);
  for (const [, init] of starts) {
    expect(JSON.parse(String(init?.body))).toEqual({
      workspaceId: existingProfile.workspaceId,
      profileId: existingProfile.id,
      mode: existingProfile.authMode,
      name: existingProfile.name,
    });
  }
  const completes = fetch.mock.calls.filter(([url]) =>
    String(url).endsWith("/login/complete"),
  );
  expect(completes).toHaveLength(1);
  expect(JSON.parse(String(completes[0]?.[1]?.body))).toEqual({
    profileId: existingProfile.id,
  });
  expect(
    fetch.mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith("/profiles") && init?.method === "POST",
    ),
  ).toHaveLength(0);
  expect(
    fetch.mock.calls.some(([url]) => String(url).includes("/cooldown")),
  ).toBe(false);
});

test("Accounts reauthenticates the selected existing profile and resets to normal onboarding after closing", async () => {
  const existingProfile: AccountProfile = {
    id: "profile-expired",
    workspaceId: "default",
    provider: "codex",
    name: "Existing subscription",
    authMode: "oauth_browser",
    status: "expired",
    artifacts: { authFilesPresent: true },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const fetch = replaceFetch(async (input) => {
    const url = String(input);
    if (url.endsWith("/login/start"))
      return Response.json({
        data: { challenge: { ...challenge, profileId: existingProfile.id } },
      });
    if (url.endsWith("/login/complete"))
      return Response.json({
        data: { profile: { ...existingProfile, status: "verified" } },
      });
    if (url.includes("/byoa-status"))
      return Response.json({ data: { ready: false, verifiedProviders: [] } });
    if (url.includes("/profiles"))
      return Response.json({ data: [existingProfile] });
    return Response.json({ data: {} });
  });
  const view = render(<AccountsPage />);
  const heading = await view.findByRole("heading", {
    name: existingProfile.name,
  });
  const menu = heading.closest("div.relative")?.querySelector("button");
  expect(menu).not.toBeNull();
  fireEvent.click(menu!);
  fireEvent.click(view.getByRole("button", { name: "Re-authenticate" }));
  expect(
    view.getByRole("heading", { name: "Re-authenticate Account" }),
  ).toBeDefined();
  fireEvent.click(view.getByRole("button", { name: "Start Authentication" }));
  await waitFor(() =>
    expect(view.getByText(challenge.instructions)).toBeDefined(),
  );
  fireEvent.click(view.getByRole("button", { name: "I completed login" }));
  await waitFor(() =>
    expect(
      view.getByRole("heading", { name: "Connected Successfully!" }),
    ).toBeDefined(),
  );
  fireEvent.click(view.getByRole("button", { name: "Continue" }));
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Done" }));
  });
  await waitFor(() =>
    expect(
      view.queryByRole("heading", { name: "Re-authenticate Account" }) === null,
    ).toBe(true),
  );

  const starts = fetch.mock.calls.filter(([url]) =>
    String(url).endsWith("/login/start"),
  );
  expect(starts).toHaveLength(1);
  expect(JSON.parse(String(starts[0]?.[1]?.body))).toEqual({
    workspaceId: existingProfile.workspaceId,
    profileId: existingProfile.id,
    mode: existingProfile.authMode,
    name: existingProfile.name,
  });
  const completes = fetch.mock.calls.filter(([url]) =>
    String(url).endsWith("/login/complete"),
  );
  expect(JSON.parse(String(completes[0]?.[1]?.body))).toEqual({
    profileId: existingProfile.id,
  });
  expect(
    fetch.mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith("/profiles") && init?.method === "POST",
    ),
  ).toHaveLength(0);

  await act(async () => {
    fireEvent.click(view.getAllByRole("button", { name: "Add Account" })[0]!);
  });
  expect(
    view.getByRole("heading", { name: "Add AI Provider Account" }),
  ).toBeDefined();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: /OpenAI Codex/ }));
  });
  expect((view.getByLabelText("Profile Name") as HTMLInputElement).value).toBe(
    "OpenAI Codex Account",
  );
  expect(
    view.queryByRole("heading", { name: "Re-authenticate Account" }),
  ).toBeNull();
});
