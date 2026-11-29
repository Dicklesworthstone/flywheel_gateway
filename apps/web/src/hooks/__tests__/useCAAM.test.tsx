import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { OnboardingWizard } from "../../components/caam/OnboardingWizard";
import { useUiStore } from "../../stores/ui";
import { useDeviceCodeFlow, usePool, useProfiles } from "../useCAAM";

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
