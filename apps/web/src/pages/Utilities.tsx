import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { StatusPill } from "../components/ui/StatusPill";
import { useUiStore } from "../stores/ui";

// ============================================================================
// Types
// ============================================================================

interface UtilityInfo {
  name: string;
  displayName: string;
  description: string;
  installed: boolean;
  version: string | null;
  expectedVersion: string;
  installCommand?: string;
}

interface DoctorResult {
  utilities: UtilityInfo[];
  allHealthy: boolean;
  installedCount: number;
  totalCount: number;
}

interface GiilResult {
  success: boolean;
  path?: string;
  width?: number;
  height?: number;
  captureMethod?: string;
  error?: string;
}

interface CsctfResult {
  success: boolean;
  markdownPath?: string;
  htmlPath?: string;
  title?: string;
  messageCount?: number;
  error?: string;
}

interface XfSearchResult {
  results: Array<{
    type: string;
    text: string;
    created_at?: string;
    score?: number;
  }>;
  total: number;
  query: string;
}

interface PtScanResult {
  processes: Array<{
    pid: number;
    name: string;
    cpu?: number;
    cpu_percent?: number;
    memory?: number;
    memory_rss_mb?: number;
    runtime?: string;
    runtime_seconds?: number;
    score: number;
    user: string;
  }>;
  total?: number;
  suspicious_count?: number;
}

interface JfpPromptItem {
  id: string;
  title: string;
  description: string;
  category: string;
  tags: string[];
  difficulty: string;
  estimatedTokens: number;
  content: string;
}

interface JfpPromptsResult {
  available: boolean;
  prompts: JfpPromptItem[];
  total: number;
  message?: string;
}

interface AprStatusResult {
  available: boolean;
  configured: boolean;
  default_workflow?: string;
  workflow_count?: number;
  workflows: string[];
  oracle_available?: boolean;
  oracle_method?: string;
  message?: string;
}

interface ToonParseResponse {
  detectedFormat: string;
  isToon: boolean;
  sourceFormat: string;
  envelopeCompliant: boolean;
  data: unknown;
}

// ============================================================================
// API Helpers
// ============================================================================

const API_BASE = "/api";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${url}`, init);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error?.message ?? body.error ?? `HTTP ${res.status}`);
  }
  return res.json();
}

// ============================================================================
// Components
// ============================================================================

function UtilityCard({ util }: { util: UtilityInfo }) {
  const queryClient = useQueryClient();

  const installMutation = useMutation({
    mutationFn: () =>
      fetchJson(`/utilities/${util.name}/install`, { method: "POST" }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["utilities"] });
    },
  });

  return (
    <div className="card">
      <div className="card__header">
        <h3>{util.displayName}</h3>
        <StatusPill tone={util.installed ? "positive" : "warning"}>
          {util.installed ? (util.version ?? "installed") : "missing"}
        </StatusPill>
      </div>
      <p className="muted">{util.description}</p>
      {!util.installed && util.installCommand && (
        <button
          className="primary-button"
          type="button"
          onClick={() => installMutation.mutate()}
          disabled={installMutation.isPending}
        >
          {installMutation.isPending ? "Installing..." : "Install"}
        </button>
      )}
      {installMutation.isError && (
        <p className="error-text">{(installMutation.error as Error).message}</p>
      )}
    </div>
  );
}

function GiilPanel() {
  const [url, setUrl] = useState("");
  const [format, setFormat] = useState<"file" | "json" | "base64">("json");

  const mutation = useMutation({
    mutationFn: () =>
      fetchJson<{ data: GiilResult }>("/utilities/giil/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, format }),
      }),
  });

  return (
    <div className="card card--wide">
      <h3>Image Download (giil)</h3>
      <p className="muted">
        Download full-resolution images from iCloud, Dropbox, Google Photos, or
        Google Drive share links.
      </p>
      <div className="form-row">
        <input
          type="url"
          className="text-input"
          placeholder="https://share.icloud.com/photos/..."
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <select
          className="select-input"
          value={format}
          onChange={(e) =>
            setFormat(e.target.value as "file" | "json" | "base64")
          }
        >
          <option value="json">JSON (metadata + path)</option>
          <option value="file">File (download only)</option>
          <option value="base64">Base64 (for API)</option>
        </select>
        <button
          className="primary-button"
          type="button"
          onClick={() => mutation.mutate()}
          disabled={mutation.isPending || !url}
        >
          {mutation.isPending ? "Downloading..." : "Download"}
        </button>
      </div>
      {mutation.isSuccess && mutation.data.data.success !== false && (
        <div className="result-box">
          <p>
            Downloaded: <code>{mutation.data.data.path}</code>
          </p>
          {mutation.data.data.width && (
            <p className="muted">
              {mutation.data.data.width}x{mutation.data.data.height} via{" "}
              {mutation.data.data.captureMethod}
            </p>
          )}
        </div>
      )}
      {mutation.isError && (
        <p className="error-text">{(mutation.error as Error).message}</p>
      )}
    </div>
  );
}

function CsctfPanel() {
  const [url, setUrl] = useState("");
  const [formats, setFormats] = useState<string[]>(["md"]);

  const mutation = useMutation({
    mutationFn: () =>
      fetchJson<{ data: CsctfResult }>("/utilities/csctf/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, formats }),
      }),
  });

  const toggleFormat = useCallback((fmt: string) => {
    setFormats((prev) =>
      prev.includes(fmt) ? prev.filter((f) => f !== fmt) : [...prev, fmt],
    );
  }, []);

  return (
    <div className="card card--wide">
      <h3>Chat Transcript Export (csctf)</h3>
      <p className="muted">
        Convert AI chat share links (ChatGPT, Gemini, Grok, Claude) to clean
        Markdown and HTML.
      </p>
      <div className="form-row">
        <input
          type="url"
          className="text-input"
          placeholder="https://chatgpt.com/share/..."
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={formats.includes("md")}
            onChange={() => toggleFormat("md")}
          />
          Markdown
        </label>
        <label className="checkbox-label">
          <input
            type="checkbox"
            checked={formats.includes("html")}
            onChange={() => toggleFormat("html")}
          />
          HTML
        </label>
        <button
          className="primary-button"
          type="button"
          onClick={() => mutation.mutate()}
          disabled={mutation.isPending || !url || formats.length === 0}
        >
          {mutation.isPending ? "Converting..." : "Convert"}
        </button>
      </div>
      {mutation.isSuccess && mutation.data.data.success !== false && (
        <div className="result-box">
          {mutation.data.data.title && <p>Title: {mutation.data.data.title}</p>}
          {mutation.data.data.messageCount !== null &&
            mutation.data.data.messageCount !== undefined && (
              <p className="muted">
                {mutation.data.data.messageCount} messages exported
              </p>
            )}
          {mutation.data.data.markdownPath && (
            <p>
              Markdown: <code>{mutation.data.data.markdownPath}</code>
            </p>
          )}
          {mutation.data.data.htmlPath && (
            <p>
              HTML: <code>{mutation.data.data.htmlPath}</code>
            </p>
          )}
        </div>
      )}
      {mutation.isError && (
        <p className="error-text">{(mutation.error as Error).message}</p>
      )}
    </div>
  );
}

function XfPanel() {
  const [query, setQuery] = useState("");
  const [types, setTypes] = useState<string[]>(["all"]);
  const [limit, setLimit] = useState(20);

  const mutation = useMutation({
    mutationFn: () =>
      fetchJson<{ data: XfSearchResult }>("/xf/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, types, limit }),
      }),
  });

  return (
    <div className="card card--wide">
      <h3>X Archive Search (xf)</h3>
      <p className="muted">
        Search tweets, DMs, likes, and Grok conversations from X data archives.
      </p>
      <div className="form-row">
        <input
          type="text"
          className="text-input"
          placeholder="Search query..."
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className="select-input"
          value={types[0]}
          onChange={(e) => setTypes([e.target.value])}
        >
          <option value="all">All types</option>
          <option value="tweet">Tweets</option>
          <option value="like">Likes</option>
          <option value="dm">DMs</option>
          <option value="grok">Grok</option>
        </select>
        <input
          type="number"
          className="text-input text-input--small"
          min={1}
          max={100}
          value={limit}
          onChange={(e) => setLimit(Number(e.target.value))}
          style={{ width: "80px" }}
        />
        <button
          className="primary-button"
          type="button"
          onClick={() => mutation.mutate()}
          disabled={mutation.isPending || !query}
        >
          {mutation.isPending ? "Searching..." : "Search"}
        </button>
      </div>
      {mutation.isSuccess && (
        <div className="result-box">
          <p className="muted">
            {mutation.data.data.total} results for "{mutation.data.data.query}"
          </p>
          <div className="result-list">
            {mutation.data.data.results.map((r) => (
              <div
                key={`${r.type}:${r.created_at ?? "unknown"}:${r.text.slice(0, 24)}`}
                className="result-item"
              >
                <StatusPill tone="muted">{r.type}</StatusPill>
                <span className="result-text">{r.text.slice(0, 200)}</span>
                {r.created_at && (
                  <span className="muted result-date">
                    {new Date(r.created_at).toLocaleDateString()}
                  </span>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {mutation.isError && (
        <p className="error-text">{(mutation.error as Error).message}</p>
      )}
    </div>
  );
}

function PtPanel() {
  const mutation = useMutation({
    mutationFn: () =>
      fetchJson<{ data: PtScanResult }>("/pt/scan", { method: "POST" }),
  });

  const totalSuspicious =
    mutation.data?.data.suspicious_count ?? mutation.data?.data.total ?? 0;

  return (
    <div className="card card--wide">
      <h3>Process Triage (pt)</h3>
      <p className="muted">
        Scan for stuck, zombie, or resource-hungry processes. Identify orphaned
        agent sessions.
      </p>
      <div className="form-row">
        <button
          className="primary-button"
          type="button"
          onClick={() => mutation.mutate()}
          disabled={mutation.isPending}
        >
          {mutation.isPending ? "Scanning..." : "Scan processes"}
        </button>
      </div>
      {mutation.isSuccess && (
        <div className="result-box">
          <p className="muted">{totalSuspicious} suspicious processes found</p>
          {mutation.data.data.processes.length > 0 && (
            <table className="mini-table">
              <thead>
                <tr>
                  <th>PID</th>
                  <th>Name</th>
                  <th>CPU%</th>
                  <th>Mem MB</th>
                  <th>Runtime</th>
                  <th>Score</th>
                </tr>
              </thead>
              <tbody>
                {mutation.data.data.processes.slice(0, 20).map((p) => {
                  const cpu = p.cpu_percent ?? p.cpu ?? 0;
                  const mem = p.memory_rss_mb ?? p.memory ?? 0;
                  const runtime =
                    p.runtime ??
                    (p.runtime_seconds !== undefined
                      ? `${Math.round(p.runtime_seconds)}s`
                      : "-");
                  return (
                    <tr key={p.pid}>
                      <td>{p.pid}</td>
                      <td>{p.name}</td>
                      <td>{cpu.toFixed(1)}</td>
                      <td>{mem.toFixed(0)}</td>
                      <td>{runtime}</td>
                      <td>{p.score.toFixed(2)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
      {mutation.isError && (
        <p className="error-text">{(mutation.error as Error).message}</p>
      )}
    </div>
  );
}

function JfpPanel() {
  const [query, setQuery] = useState("");
  const [mode, setMode] = useState<"search" | "suggest">("search");

  const mutation = useMutation({
    mutationFn: () => {
      const params = new URLSearchParams();
      if (query.trim()) {
        params.set(mode === "suggest" ? "task" : "q", query.trim());
      }
      return fetchJson<{ data: JfpPromptsResult }>(
        `/utilities/jfp/prompts?${params.toString()}`,
      );
    },
  });

  return (
    <div className="card card--wide">
      <h3>Jeffrey&apos;s Prompts (jfp)</h3>
      <p className="muted">
        Browse, search, and suggest battle-tested agent prompts from the JFP CLI
        library.
      </p>
      <div className="form-row">
        <input
          type="text"
          className="text-input"
          placeholder={
            mode === "suggest"
              ? "Describe task (e.g., reality check codebase)..."
              : "Search prompts (leave blank to list all)..."
          }
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className="select-input"
          value={mode}
          onChange={(e) => setMode(e.target.value as "search" | "suggest")}
        >
          <option value="search">Search / List</option>
          <option value="suggest">Suggest for Task</option>
        </select>
        <button
          className="primary-button"
          type="button"
          onClick={() => mutation.mutate()}
          disabled={mutation.isPending}
        >
          {mutation.isPending ? "Loading..." : "Query JFP"}
        </button>
      </div>
      {mutation.isSuccess && (
        <div className="result-box">
          {!mutation.data.data.available ? (
            <p className="muted">
              {mutation.data.data.message ?? "jfp CLI is not installed"}
            </p>
          ) : (
            <>
              <p className="muted">
                {mutation.data.data.total} prompt(s) returned
              </p>
              <div className="result-list">
                {mutation.data.data.prompts.slice(0, 10).map((p) => (
                  <div key={p.id} className="result-item">
                    <StatusPill tone="info">{p.category}</StatusPill>
                    <strong>{p.title}</strong>
                    <span className="muted">{p.description}</span>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}
      {mutation.isError && (
        <p className="error-text">{(mutation.error as Error).message}</p>
      )}
    </div>
  );
}

function AprPanel() {
  const { data, isFetching, refetch } = useQuery({
    queryKey: ["utilities", "apr", "status"],
    queryFn: () =>
      fetchJson<{ data: AprStatusResult }>("/utilities/apr/status"),
    enabled: false,
  });

  const apr = data?.data;

  return (
    <div className="card card--wide">
      <h3>Automated Plan Reviser (apr)</h3>
      <p className="muted">
        Inspect APR specification refinement workflows and oracle configuration.
      </p>
      <div className="form-row">
        <button
          className="primary-button"
          type="button"
          onClick={() => refetch()}
          disabled={isFetching}
        >
          {isFetching ? "Checking APR..." : "Check APR Workflows"}
        </button>
      </div>
      {apr && (
        <div className="result-box">
          {!apr.available ? (
            <p className="muted">{apr.message ?? "apr CLI is not installed"}</p>
          ) : (
            <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
              <StatusPill tone={apr.configured ? "positive" : "warning"}>
                {apr.configured ? "Configured" : "Unconfigured"}
              </StatusPill>
              <StatusPill tone={apr.oracle_available ? "positive" : "muted"}>
                Oracle: {apr.oracle_method ?? "none"}
              </StatusPill>
              <span className="muted">
                Workflows ({apr.workflow_count ?? apr.workflows.length}):{" "}
                {apr.workflows.join(", ") || "none"}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToonPanel() {
  const [input, setInput] = useState(
    "─── Agent Summary ───\n│ status: healthy │\n│ active_beads: 4 │",
  );

  const mutation = useMutation({
    mutationFn: () =>
      fetchJson<{ data: ToonParseResponse }>("/utilities/toon/parse", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input }),
      }),
  });

  return (
    <div className="card card--wide">
      <h3>TOON / Output Format Inspector (toon)</h3>
      <p className="muted">
        Detect, parse, and normalize TOON box-drawing output, JSON, JSONL, CSV,
        or SARIF envelopes into structured JSON.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
        <textarea
          className="text-input"
          rows={3}
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Paste TOON, JSON, JSONL, CSV, or SARIF output..."
        />
        <div className="form-row">
          <button
            className="primary-button"
            type="button"
            onClick={() => mutation.mutate()}
            disabled={mutation.isPending || !input.trim()}
          >
            {mutation.isPending ? "Parsing..." : "Parse & Normalize"}
          </button>
        </div>
      </div>
      {mutation.isSuccess && (
        <div className="result-box">
          <div
            style={{
              display: "flex",
              gap: "8px",
              alignItems: "center",
              marginBottom: "8px",
            }}
          >
            <StatusPill tone="info">
              Format: {mutation.data.data.detectedFormat}
            </StatusPill>
            <StatusPill tone={mutation.data.data.isToon ? "positive" : "muted"}>
              {mutation.data.data.isToon ? "TOON Detected" : "Standard Format"}
            </StatusPill>
          </div>
          <pre
            style={{
              margin: 0,
              fontSize: "12px",
              overflowX: "auto",
              padding: "8px",
              background: "rgba(0,0,0,0.2)",
              borderRadius: "6px",
            }}
          >
            {JSON.stringify(mutation.data.data.data, null, 2)}
          </pre>
        </div>
      )}
      {mutation.isError && (
        <p className="error-text">{(mutation.error as Error).message}</p>
      )}
    </div>
  );
}

function RchPanel() {
  const {
    data: healthData,
    isFetching: healthFetching,
    refetch: refetchHealth,
  } = useQuery({
    queryKey: ["utilities", "rch", "health"],
    queryFn: () =>
      fetchJson<{
        data: {
          available?: boolean;
          healthy?: boolean;
          version?: string;
          daemonRunning?: boolean;
          workersOnline?: number;
          workersTotal?: number;
        };
      }>("/rch/health"),
    enabled: false,
  });

  const {
    data: workersData,
    isFetching: workersFetching,
    refetch: refetchWorkers,
  } = useQuery({
    queryKey: ["utilities", "rch", "workers"],
    queryFn: () =>
      fetchJson<{
        data: {
          workers: Array<{
            name: string;
            host: string;
            status?: string;
            cpu_cores?: number;
          }>;
          summary: { total: number; online: number; busy: number };
        };
      }>("/rch/workers"),
    enabled: false,
  });

  const handleCheck = () => {
    refetchHealth();
    refetchWorkers();
  };

  const health = healthData?.data;
  const workers = workersData?.data;

  return (
    <div className="card card--wide">
      <h3>Remote Compilation Helper (rch)</h3>
      <p className="muted">
        Inspect remote compilation workers, daemon health, and offload capacity.
      </p>
      <div className="form-row">
        <button
          className="primary-button"
          type="button"
          onClick={handleCheck}
          disabled={healthFetching || workersFetching}
        >
          {healthFetching || workersFetching
            ? "Checking RCH..."
            : "Check RCH Workers & Health"}
        </button>
      </div>
      {(health || workers) && (
        <div className="result-box">
          <div style={{ display: "flex", gap: "12px", flexWrap: "wrap" }}>
            {health && (
              <>
                <StatusPill tone={health.available ? "positive" : "warning"}>
                  {health.available ? "CLI Installed" : "CLI Not Installed"}
                </StatusPill>
                <StatusPill tone={health.healthy ? "positive" : "muted"}>
                  {health.healthy ? "Healthy" : "Degraded / Offline"}
                </StatusPill>
              </>
            )}
            {workers && (
              <span className="muted">
                Workers: {workers.summary.online}/{workers.summary.total} online
                ({workers.summary.busy} busy)
              </span>
            )}
          </div>
          {workers && workers.workers.length > 0 && (
            <div className="result-list" style={{ marginTop: "8px" }}>
              {workers.workers.map((w) => (
                <div key={w.name} className="result-item">
                  <StatusPill
                    tone={w.status === "online" ? "positive" : "muted"}
                  >
                    {w.status ?? "unknown"}
                  </StatusPill>
                  <strong>{w.name}</strong>
                  <span className="muted">{w.host}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

interface ScannerFinding {
  id: string;
  language?: string;
  scope?: "project" | "project_aggregate";
  count?: number;
  type: string;
  severity: "critical" | "high" | "medium" | "low";
  file: string;
  line: number;
  column: number;
  message: string;
  suggestion?: string;
  category: string;
  confidence?: number;
  confidenceLabel?: string;
  status: "open" | "dismissed" | "fixed";
  ruleId?: string;
  beadId?: string | null;
  beadCreationStatus?: "pending" | "created" | "uncertain";
  dismissedBy?: string;
  dismissReason?: string;
}

const SCANNER_PAGE_SIZE = 20;
const FINDING_PRIORITY = { critical: 0, high: 1, medium: 2, low: 3 };

function ScannerFindingCard({
  finding,
  onReviewed,
}: {
  finding: ScannerFinding;
  onReviewed: (message: string) => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const [priority, setPriority] = useState(FINDING_PRIORITY[finding.severity]);
  const [reviewer, setReviewer] = useState("");
  const [reason, setReason] = useState("");
  const [showDismiss, setShowDismiss] = useState(false);
  const [createdBeadId, setCreatedBeadId] = useState<string | null>(null);
  const [recoveryBeadId, setRecoveryBeadId] = useState("");
  const linkedBeadId = finding.beadId ?? createdBeadId;
  const creationBlocked =
    finding.beadCreationStatus === "pending" ||
    finding.beadCreationStatus === "uncertain";
  const confidence =
    finding.confidenceLabel ??
    (typeof finding.confidence === "number" &&
    Number.isFinite(finding.confidence)
      ? `${Math.round(finding.confidence * 100)}%`
      : "Not reported");

  const createBead = useMutation({
    mutationFn: async () => {
      const response = await fetchJson<{ data: { beadId: string } }>(
        `/scanner/findings/${encodeURIComponent(finding.id)}/create-bead`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ priority }),
        },
      );
      if (!response.data?.beadId) {
        throw new Error(
          "The gateway did not return a bead ID. Refresh findings before retrying.",
        );
      }
      return response.data.beadId;
    },
    onSuccess: async (beadId) => {
      setCreatedBeadId(beadId);
      await onReviewed(`Linked finding to bead ${beadId}.`);
    },
    onError: () =>
      queryClient.invalidateQueries({ queryKey: ["utilities", "scanner"] }),
  });

  const linkBead = useMutation({
    mutationFn: async () => {
      const response = await fetchJson<{ data: { beadId: string } }>(
        `/scanner/findings/${encodeURIComponent(finding.id)}/link-bead`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ beadId: recoveryBeadId.trim() }),
        },
      );
      if (!response.data?.beadId) {
        throw new Error(
          "The gateway did not confirm the bead link. Refresh findings before retrying.",
        );
      }
      return response.data.beadId;
    },
    onSuccess: async (beadId) => {
      setCreatedBeadId(beadId);
      createBead.reset();
      await onReviewed(`Linked finding to existing bead ${beadId}.`);
    },
    onError: () =>
      queryClient.invalidateQueries({ queryKey: ["utilities", "scanner"] }),
  });

  const dismiss = useMutation({
    mutationFn: () =>
      fetchJson(`/scanner/findings/${encodeURIComponent(finding.id)}/dismiss`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          dismissedBy: reviewer.trim(),
          reason: reason.trim(),
        }),
      }),
    onSuccess: async () => {
      setShowDismiss(false);
      await onReviewed(`Dismissed finding in ${finding.file}:${finding.line}.`);
    },
  });
  const busy = createBead.isPending || linkBead.isPending || dismiss.isPending;
  const actionError = linkBead.error ?? createBead.error ?? dismiss.error;

  return (
    <article
      className="result-box"
      aria-label={`Finding ${finding.id}`}
      style={{ overflowWrap: "anywhere" }}
    >
      <div className="form-row">
        <StatusPill
          tone={
            finding.severity === "critical" || finding.severity === "high"
              ? "danger"
              : "warning"
          }
        >
          {finding.severity}
        </StatusPill>
        <StatusPill tone={finding.status === "open" ? "warning" : "muted"}>
          {finding.status}
        </StatusPill>
        <code>
          {finding.scope || !finding.file
            ? "Project finding"
            : `${finding.file}:${finding.line}:${finding.column}`}
        </code>
        {finding.count !== undefined && (
          <span>{finding.count} occurrences</span>
        )}
      </div>
      <p>{finding.message}</p>
      <p className="muted">
        {finding.language ? `${finding.language} · ` : ""}
        {finding.category}
        {finding.ruleId ? ` · ${finding.ruleId}` : ""}
        {` · Confidence: ${confidence}`}
      </p>
      {finding.suggestion && (
        <p>
          <strong>Suggestion:</strong> {finding.suggestion}
        </p>
      )}
      {finding.status === "dismissed" && (
        <p className="muted">
          {finding.dismissedBy
            ? `Dismissed by ${finding.dismissedBy}`
            : "Dismissed"}
          : {finding.dismissReason ?? "No reason recorded"}
        </p>
      )}
      {linkedBeadId && (
        <p>
          <a href="/beads">View beads</a> · Linked bead{" "}
          <code>{linkedBeadId}</code>
        </p>
      )}
      {!linkedBeadId && finding.beadCreationStatus === "pending" && (
        <output className="muted">
          Bead creation is in progress. Refresh findings to check its status, or
          link the matching existing bead below.
        </output>
      )}
      {!linkedBeadId && finding.beadCreationStatus === "uncertain" && (
        <p className="error-text" role="alert">
          Bead creation needs reconciliation. <a href="/beads">Inspect Beads</a>{" "}
          and link the matching existing bead below.
        </p>
      )}
      {!linkedBeadId && creationBlocked && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && recoveryBeadId.trim()) linkBead.mutate();
          }}
        >
          <p className="muted">
            The gateway verifies that the existing bead belongs to this finding
            and project.
          </p>
          <label className="form-row">
            Existing bead ID
            <input
              className="text-input"
              value={recoveryBeadId}
              required
              disabled={busy}
              onChange={(event) => setRecoveryBeadId(event.target.value)}
            />
          </label>
          <button
            className="secondary-button"
            type="submit"
            disabled={busy || !recoveryBeadId.trim()}
          >
            {linkBead.isPending ? "Checking bead..." : "Link existing bead"}
          </button>
        </form>
      )}
      {finding.status === "open" && (
        <div className="form-row">
          {!linkedBeadId && (
            <>
              <label>
                Bead priority
                <select
                  className="select-input"
                  aria-label={`Bead priority for ${finding.id}`}
                  value={priority}
                  disabled={busy || creationBlocked}
                  onChange={(event) => setPriority(Number(event.target.value))}
                >
                  <option value={0}>P0 · Critical</option>
                  <option value={1}>P1 · High</option>
                  <option value={2}>P2 · Medium</option>
                  <option value={3}>P3 · Low</option>
                  <option value={4}>P4 · Backlog</option>
                </select>
              </label>
              <button
                className="primary-button"
                type="button"
                disabled={busy || creationBlocked}
                onClick={() => createBead.mutate()}
              >
                {createBead.isPending ? "Creating bead..." : "Create bead"}
              </button>
            </>
          )}
          <button
            className="secondary-button"
            type="button"
            disabled={busy}
            aria-expanded={showDismiss}
            onClick={() => setShowDismiss(!showDismiss)}
          >
            {showDismiss ? "Cancel dismissal" : "Dismiss finding"}
          </button>
        </div>
      )}
      {showDismiss && finding.status === "open" && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!busy && reviewer.trim() && reason.trim()) dismiss.mutate();
          }}
        >
          <label className="form-row">
            Reviewer
            <input
              className="text-input"
              value={reviewer}
              disabled={busy}
              required
              onChange={(event) => setReviewer(event.target.value)}
            />
          </label>
          <label className="form-row">
            Dismissal reason
            <textarea
              className="text-input"
              value={reason}
              maxLength={500}
              disabled={busy}
              required
              onChange={(event) => setReason(event.target.value)}
            />
          </label>
          <button
            className="secondary-button"
            type="submit"
            disabled={busy || !reviewer.trim() || !reason.trim()}
          >
            {dismiss.isPending ? "Dismissing..." : "Confirm dismissal"}
          </button>
        </form>
      )}
      {actionError && (
        <p className="error-text" role="alert">
          {actionError.message}
        </p>
      )}
    </article>
  );
}

export function UbsScannerPanel() {
  const queryClient = useQueryClient();
  const mockMode = useUiStore((state) => state.mockMode);
  const [scanProfile, setScanProfile] = useState<"strict" | "loose">("strict");
  const [status, setStatus] = useState<ScannerFinding["status"] | "all">(
    "open",
  );
  const [severity, setSeverity] = useState<ScannerFinding["severity"] | "all">(
    "all",
  );
  const [fileDraft, setFileDraft] = useState("");
  const [fileFilter, setFileFilter] = useState("");
  const [offset, setOffset] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);

  const { data: statsData, error: statsError } = useQuery({
    queryKey: ["utilities", "scanner", "stats"],
    queryFn: () =>
      fetchJson<{
        data: {
          totalScans?: number;
          openFindings?: number;
          dismissedFindings?: number;
          bySeverity?: Record<string, number>;
        };
      }>("/scanner/stats"),
    staleTime: 30_000,
    enabled: !mockMode,
  });

  const {
    data: findingsData,
    error: findingsError,
    isPending: findingsPending,
    isFetching: findingsFetching,
    refetch: refetchFindings,
  } = useQuery({
    queryKey: [
      "utilities",
      "scanner",
      "findings",
      status,
      severity,
      fileFilter,
      offset,
    ],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        limit: String(SCANNER_PAGE_SIZE),
        offset: String(offset),
      });
      if (status !== "all") params.set("status", status);
      if (severity !== "all") params.set("severity", severity);
      if (fileFilter) params.set("file", fileFilter);
      return fetchJson<{ data: ScannerFinding[]; hasMore: boolean }>(
        `/scanner/findings?${params}`,
        { signal },
      );
    },
    staleTime: 30_000,
    enabled: !mockMode,
  });

  async function refreshReview(message: string) {
    setNotice(message);
    setOffset(0);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["utilities", "scanner"] }),
      queryClient.invalidateQueries({ queryKey: ["beads"] }),
    ]);
  }

  const scanMutation = useMutation({
    mutationFn: () =>
      fetchJson<{
        data: {
          scanId: string;
          status: string;
          filesScanned: number;
          findingsCount: number;
          error?: string;
        };
      }>("/scanner/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ profile: scanProfile }),
      }),
    onSuccess: (response) =>
      refreshReview(
        response.data.status === "error"
          ? "The scan could not complete. Review the scanner error below."
          : "Scan finished. Findings have been refreshed.",
      ),
  });

  const stats = statsData?.data;
  const findings = findingsData?.data ?? [];

  if (mockMode) {
    return (
      <section className="card card--wide" aria-label="Scanner findings">
        <h3>Ultimate Bug Scanner (ubs)</h3>
        <p className="muted">
          Turn off demo mode to scan a live project and review findings.
        </p>
      </section>
    );
  }

  return (
    <section className="card card--wide" aria-label="Scanner findings">
      <h3>Ultimate Bug Scanner (ubs)</h3>
      <p className="muted">
        Review code health findings, create prioritized beads, and record
        dismissal decisions.
      </p>
      <div className="form-row">
        <select
          className="select-input"
          aria-label="Scanner profile"
          value={scanProfile}
          onChange={(e) => setScanProfile(e.target.value as "strict" | "loose")}
        >
          <option value="strict">Strict Profile</option>
          <option value="loose">Loose Profile</option>
        </select>
        <button
          className="primary-button"
          type="button"
          onClick={() => scanMutation.mutate()}
          disabled={scanMutation.isPending}
        >
          {scanMutation.isPending ? "Scanning..." : "Run UBS Scan"}
        </button>
        {stats && (
          <StatusPill
            tone={(stats.openFindings ?? 0) === 0 ? "positive" : "warning"}
          >
            {stats.openFindings ?? 0} open findings ({stats.totalScans ?? 0}{" "}
            scans)
          </StatusPill>
        )}
      </div>
      {scanMutation.isSuccess && (
        <div className="result-box">
          <p className="muted">
            Scan <code>{scanMutation.data.data.scanId}</code> (
            {scanMutation.data.data.status}):{" "}
            {scanMutation.data.data.filesScanned} files scanned,{" "}
            {scanMutation.data.data.findingsCount} findings.
          </p>
          {scanMutation.data.data.error && (
            <p className="error-text" role="alert">
              {scanMutation.data.data.error}
            </p>
          )}
        </div>
      )}
      <div className="form-row">
        <label>
          Finding status
          <select
            className="select-input"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as typeof status);
              setOffset(0);
            }}
          >
            <option value="open">Open</option>
            <option value="dismissed">Dismissed</option>
            <option value="fixed">Fixed</option>
            <option value="all">All statuses</option>
          </select>
        </label>
        <label>
          Finding severity
          <select
            className="select-input"
            value={severity}
            onChange={(event) => {
              setSeverity(event.target.value as typeof severity);
              setOffset(0);
            }}
          >
            <option value="all">All severities</option>
            <option value="critical">Critical</option>
            <option value="high">High</option>
            <option value="medium">Medium</option>
            <option value="low">Low</option>
          </select>
        </label>
        <button
          className="secondary-button"
          type="button"
          disabled={findingsFetching}
          onClick={() => void refetchFindings()}
        >
          Refresh findings
        </button>
      </div>
      <form
        className="form-row"
        onSubmit={(event) => {
          event.preventDefault();
          setFileFilter(fileDraft.trim());
          setOffset(0);
        }}
      >
        <label>
          File path contains
          <input
            className="text-input"
            value={fileDraft}
            onChange={(event) => setFileDraft(event.target.value)}
            placeholder="src/"
          />
        </label>
        <button className="secondary-button" type="submit">
          Filter files
        </button>
      </form>
      {notice && <output className="muted">{notice}</output>}
      {statsError && (
        <p className="error-text" role="alert">
          Scanner statistics: {statsError.message}
        </p>
      )}
      {findingsError && (
        <p className="error-text" role="alert">
          Could not load findings: {findingsError.message}
        </p>
      )}
      {findingsPending && (
        <output className="muted">Loading findings...</output>
      )}
      {!findingsPending && !findingsError && findings.length === 0 && (
        <p className="muted">No findings match these filters.</p>
      )}
      <div className="result-list" aria-busy={findingsFetching}>
        {findings.map((finding) => (
          <ScannerFindingCard
            key={finding.id}
            finding={finding}
            onReviewed={refreshReview}
          />
        ))}
      </div>
      <nav className="form-row" aria-label="Finding pagination">
        <button
          className="secondary-button"
          type="button"
          disabled={offset === 0 || findingsFetching}
          onClick={() => setOffset(Math.max(0, offset - SCANNER_PAGE_SIZE))}
        >
          Previous findings
        </button>
        <span className="muted">
          Page {Math.floor(offset / SCANNER_PAGE_SIZE) + 1}
        </span>
        <button
          className="secondary-button"
          type="button"
          disabled={!findingsData?.hasMore || findingsFetching}
          onClick={() => setOffset(offset + SCANNER_PAGE_SIZE)}
        >
          Next findings
        </button>
      </nav>
      {scanMutation.isError && (
        <p className="error-text" role="alert">
          {scanMutation.error.message}
        </p>
      )}
    </section>
  );
}

function MetaSkillKnowledgePanel() {
  const [query, setQuery] = useState("");
  const [searchTerm, setSearchTerm] = useState("");

  const { data: availData } = useQuery({
    queryKey: ["utilities", "knowledge", "available"],
    queryFn: () =>
      fetchJson<{ data: { available: boolean } }>("/knowledge/available").catch(
        () => ({ data: { available: false } }),
      ),
    staleTime: 30_000,
  });

  const { data: basesData } = useQuery({
    queryKey: ["utilities", "knowledge", "bases"],
    queryFn: () =>
      fetchJson<{
        data: {
          knowledgeBases?: Array<{ name: string; entryCount?: number }>;
          count?: number;
        };
      }>("/knowledge/bases").catch(() => ({
        data: { knowledgeBases: [], count: 0 },
      })),
    staleTime: 30_000,
  });

  const { data: searchData, isFetching: searching } = useQuery({
    queryKey: ["utilities", "knowledge", "search", searchTerm],
    queryFn: () =>
      fetchJson<{
        data: {
          results?: Array<{
            id: string;
            title?: string;
            snippet?: string;
            score?: number;
          }>;
        };
      }>(`/knowledge/search?q=${encodeURIComponent(searchTerm)}`).catch(() => ({
        data: { results: [] },
      })),
    enabled: searchTerm.trim().length > 0,
  });

  const available = availData?.data?.available ?? false;
  const bases = basesData?.data?.knowledgeBases ?? [];
  const results = searchData?.data?.results ?? [];

  return (
    <div className="card card--wide">
      <div className="card__header">
        <h3>Meta Skill Knowledge Base (ms)</h3>
        <StatusPill tone={available ? "positive" : "muted"}>
          {available ? "ms ready" : "standby"} ({bases.length} KBs)
        </StatusPill>
      </div>
      <p className="muted">
        Hybrid semantic search across Meta Skill knowledge bases
        (/api/knowledge/bases, /api/knowledge/search).
      </p>
      <div className="form-row">
        <input
          className="text-input"
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search knowledge entries..."
        />
        <button
          className="primary-button"
          type="button"
          disabled={!query.trim() || searching}
          onClick={() => setSearchTerm(query.trim())}
        >
          {searching ? "Searching..." : "Search Knowledge"}
        </button>
      </div>
      {results.length > 0 && (
        <div className="result-box" style={{ marginTop: "8px" }}>
          <div className="result-list">
            {results.slice(0, 5).map((r) => (
              <div key={r.id} className="result-item">
                <strong>{r.title ?? r.id}</strong>
                {r.score !== undefined && (
                  <StatusPill tone="info">
                    {(r.score * 100).toFixed(0)}%
                  </StatusPill>
                )}
                {r.snippet && <span className="muted">{r.snippet}</span>}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

// ============================================================================
// Page
// ============================================================================

export function UtilitiesPage() {
  const { data: doctor, isLoading } = useQuery({
    queryKey: ["utilities", "doctor"],
    queryFn: () => fetchJson<{ data: DoctorResult }>("/utilities/doctor"),
    staleTime: 30_000,
  });

  const utils = doctor?.data?.utilities ?? [];

  return (
    <div className="page">
      <div className="page__header">
        <h2>Utilities</h2>
        {doctor?.data && (
          <StatusPill tone={doctor.data.allHealthy ? "positive" : "warning"}>
            {doctor.data.installedCount}/{doctor.data.totalCount} installed
          </StatusPill>
        )}
      </div>

      {isLoading && <p className="muted">Loading utility status...</p>}

      {utils.length > 0 && (
        <div className="grid grid--3">
          {utils.map((u) => (
            <UtilityCard key={u.name} util={u} />
          ))}
        </div>
      )}

      <h2 style={{ marginTop: "2rem" }}>Tool Workflows</h2>

      <GiilPanel />
      <CsctfPanel />
      <XfPanel />
      <PtPanel />
      <JfpPanel />
      <AprPanel />
      <ToonPanel />
      <RchPanel />
      <UbsScannerPanel />
      <MetaSkillKnowledgePanel />
    </div>
  );
}
