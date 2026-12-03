import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { z } from "zod";
import { useUiStore } from "../stores/ui";

const timestamp = z.string().datetime({ offset: true });
const approvalSchema = z.object({
  id: z.string().min(1),
  agentId: z.string().min(1),
  sessionId: z.string().min(1),
  workspaceId: z.string().min(1),
  operation: z.object({
    type: z.enum([
      "filesystem",
      "git",
      "network",
      "execution",
      "resources",
      "content",
    ]),
    command: z.string().optional(),
    path: z.string().optional(),
    description: z.string(),
    details: z.record(z.string(), z.unknown()),
  }),
  rule: z.object({
    id: z.string(),
    name: z.string(),
    message: z.string().optional(),
    description: z.string().optional(),
  }),
  context: z.object({
    recentActions: z.array(z.string()),
    taskDescription: z.string().optional(),
  }),
  status: z.enum(["pending", "approved", "denied", "expired", "cancelled"]),
  requestedAt: timestamp,
  expiresAt: timestamp,
  decidedBy: z.string().optional(),
  decidedAt: timestamp.optional(),
  decisionReason: z.string().optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]),
});

/** Wire shape returned by the native gateway approval API, distinct from SLB. */
export type SafetyApproval = z.infer<typeof approvalSchema>;
export type ApprovalDecision = "approved" | "denied";

async function request(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(`/api/safety/approvals${path}`, init);
  const body = await response.json().catch(() => undefined);
  if (!response.ok) {
    const error = body?.error;
    const message =
      typeof error?.message === "string"
        ? error.message
        : `Approval request failed (${response.status})`;
    const hint = typeof error?.hint === "string" ? `. ${error.hint}` : "";
    throw new Error(`${message}${hint}`);
  }
  if (!body || typeof body !== "object" || !("data" in body)) {
    throw new Error("The gateway returned an invalid approval response.");
  }
  return body.data;
}

function parseApproval(value: unknown, expectedId?: string): SafetyApproval {
  const parsed = approvalSchema.safeParse(value);
  if (!parsed.success || (expectedId && parsed.data.id !== expectedId)) {
    throw new Error(
      "The gateway returned invalid approval details. Refresh before reviewing this operation.",
    );
  }
  return parsed.data;
}

function reviewedOperation(approval: SafetyApproval): string {
  return JSON.stringify({
    agentId: approval.agentId,
    sessionId: approval.sessionId,
    workspaceId: approval.workspaceId,
    operation: approval.operation,
    rule: approval.rule,
    context: approval.context,
    expiresAt: approval.expiresAt,
    requestedAt: approval.requestedAt,
  });
}

const approvalsKey = ["safety", "approvals"] as const;

export function useApprovals(selectedId: string | null) {
  const mockMode = useUiStore((state) => state.mockMode);
  const client = useQueryClient();
  const pending = useQuery({
    queryKey: [...approvalsKey, "pending"],
    enabled: !mockMode,
    retry: false,
    staleTime: 0,
    refetchInterval: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    queryFn: async ({ signal }): Promise<SafetyApproval[]> => {
      const data = await request("?status=pending", { signal });
      if (!Array.isArray(data))
        throw new Error("The gateway returned an invalid approval queue.");
      return data
        .map((item) => parseApproval(item))
        .filter((item) => item.status === "pending");
    },
  });
  const detail = useQuery({
    queryKey: [...approvalsKey, "detail", selectedId],
    enabled: !mockMode && Boolean(selectedId),
    retry: false,
    staleTime: 0,
    refetchInterval: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    queryFn: async ({ signal }) =>
      parseApproval(
        await request(`/${encodeURIComponent(selectedId!)}`, { signal }),
        selectedId!,
      ),
  });
  const decide = useMutation({
    retry: false,
    // A disconnected review must fail visibly instead of being queued and
    // silently submitted after the operator's browser reconnects.
    networkMode: "always",
    mutationFn: async (input: {
      approval: SafetyApproval;
      decision: ApprovalDecision;
      reason: string;
    }) => {
      if (mockMode)
        throw new Error("Turn off demo mode to decide an approval.");
      const id = input.approval.id;
      const latest = parseApproval(
        await request(`/${encodeURIComponent(id)}`),
        id,
      );
      client.setQueryData([...approvalsKey, "detail", id], latest);
      if (latest.status !== "pending")
        throw new Error(`This request is already ${latest.status}.`);
      if (Date.parse(latest.expiresAt) <= Date.now())
        throw new Error("This approval request has expired.");
      if (reviewedOperation(latest) !== reviewedOperation(input.approval)) {
        throw new Error(
          "The operation changed while you were reviewing it. Review the updated details before deciding.",
        );
      }
      const data = await request(`/${encodeURIComponent(id)}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          decision: input.decision,
          ...(input.reason.trim() && { reason: input.reason.trim() }),
        }),
      });
      const result = z
        .object({ success: z.literal(true), request: approvalSchema })
        .safeParse(data);
      if (
        !result.success ||
        result.data.request.id !== id ||
        result.data.request.status !== input.decision
      ) {
        throw new Error(
          "The gateway did not confirm this decision. Refresh the request before trying again.",
        );
      }
      client.setQueryData([...approvalsKey, "detail", id], result.data.request);
      return result.data.request;
    },
    onSettled: async () => {
      await Promise.all([
        client.invalidateQueries({ queryKey: approvalsKey }),
        client.invalidateQueries({ queryKey: ["agents"] }),
      ]);
    },
  });
  return { pending, detail, decide, mockMode };
}
