import { stat } from "node:fs/promises";
import path from "node:path";
import type {
  BrClient,
  BrCloseOptions,
  BrCommandOptions,
  BrCreateInput,
  BrIssue,
  BrListOptions,
  BrReadyOptions,
  BrSyncOptions,
  BrSyncResult,
  BrSyncStatus,
  BrUpdateInput,
  BvCommandOptions,
  BvGraphOptions,
  BvGraphResult,
  BvInsightsResult,
  BvPlanResult,
  BvTriageResult,
} from "@flywheel/flywheel-clients";
import {
  closeBrIssues,
  createBrIssue,
  getBrClient,
  getBrList,
  getBrReady,
  getBrShow,
  getBrSyncStatus,
  syncBr,
  updateBrIssues,
} from "./br.service";
import {
  clearBvCache,
  getBvGraph,
  getBvInsights,
  getBvPlan,
  getBvTriage,
  withBeadsProjectScope,
} from "./bv.service";
import { getFleetRepo, getFleetRepos } from "./ru-fleet.service";

export interface BeadsProject {
  repositoryId: string;
  name: string;
  path: string;
}

async function hasBeadsDirectory(localPath: string): Promise<boolean> {
  if (!path.isAbsolute(localPath)) return false;
  try {
    return (await stat(path.join(localPath, ".beads"))).isDirectory();
  } catch {
    return false;
  }
}

/** Only fleet-managed, locally available trackers can be selected by an API client. */
export async function resolveBeadsProject(
  repositoryId: string,
): Promise<BeadsProject | null> {
  const repo = await getFleetRepo(repositoryId);
  if (
    !repo?.isCloned ||
    !repo.localPath ||
    !(await hasBeadsDirectory(repo.localPath))
  )
    return null;
  return {
    repositoryId: repo.id,
    name: repo.fullName,
    path: path.resolve(repo.localPath),
  };
}

export async function listBeadsProjects(): Promise<BeadsProject[]> {
  const projects: BeadsProject[] = [];
  let offset = 0;
  for (;;) {
    const { repos, total } = await getFleetRepos({
      isCloned: true,
      limit: 100,
      offset,
    });
    for (const repo of repos) {
      if (repo.localPath && (await hasBeadsDirectory(repo.localPath))) {
        projects.push({
          repositoryId: repo.id,
          name: repo.fullName,
          path: path.resolve(repo.localPath),
        });
      }
    }
    offset += repos.length;
    if (repos.length === 0 || offset >= total) return projects;
  }
}

export interface CreateBeadsServiceOptions {
  brClient?: BrClient;
}

export interface BeadsService {
  blocked: BrClient["blocked"];
  addDependency: BrClient["addDependency"];
  // BV (triage/insights/plan/graph)
  getTriage: (options?: BvCommandOptions) => Promise<BvTriageResult>;
  getInsights: (options?: BvCommandOptions) => Promise<BvInsightsResult>;
  getPlan: (options?: BvCommandOptions) => Promise<BvPlanResult>;
  getGraph: (options?: BvGraphOptions) => Promise<BvGraphResult>;

  // BR CRUD operations
  ready: (options?: BrReadyOptions) => Promise<BrIssue[]>;
  list: (options?: BrListOptions) => Promise<BrIssue[]>;
  show: (
    ids: string | string[],
    options?: BrCommandOptions,
  ) => Promise<BrIssue[]>;
  create: (
    input: BrCreateInput,
    options?: BrCommandOptions,
  ) => Promise<BrIssue>;
  update: (
    ids: string | string[],
    input: BrUpdateInput,
    options?: BrCommandOptions,
  ) => Promise<BrIssue[]>;
  close: (
    ids: string | string[],
    options?: BrCloseOptions,
  ) => Promise<BrIssue[]>;

  // BR sync operations
  syncStatus: (options?: BrCommandOptions) => Promise<BrSyncStatus>;
  sync: (options?: BrSyncOptions) => Promise<BrSyncResult>;
}

export function createBeadsService(
  options: CreateBeadsServiceOptions = {},
): BeadsService {
  const brClient = options.brClient;

  return {
    blocked: (options) => (brClient ?? getBrClient()).blocked(options),
    addDependency: async (id, input, options) => {
      const dependency = await (brClient ?? getBrClient()).addDependency(
        id,
        input,
        options,
      );
      clearBvCache(options?.cwd);
      return dependency;
    },
    // BV operations
    getTriage: (options) => getBvTriage(options),
    getInsights: (options) => getBvInsights(options),
    getPlan: (options) => getBvPlan(options),
    getGraph: (options?: BvGraphOptions) => getBvGraph(options),

    // BR CRUD operations
    ready: (options?: BrReadyOptions) =>
      brClient ? brClient.ready(options) : getBrReady(options),
    list: (options?: BrListOptions) =>
      brClient ? brClient.list(options) : getBrList(options),
    show: (ids, options) =>
      brClient ? brClient.show(ids, options) : getBrShow(ids, options),
    create: (input, options) =>
      brClient
        ? brClient.create(input, options)
        : createBrIssue(input, options),
    update: (ids, input, options) =>
      brClient
        ? brClient.update(ids, input, options)
        : updateBrIssues(ids, input, options),
    close: (ids, options) =>
      brClient ? brClient.close(ids, options) : closeBrIssues(ids, options),

    // BR sync operations
    syncStatus: (options) =>
      brClient ? brClient.syncStatus(options) : getBrSyncStatus(options),
    sync: (options) => (brClient ? brClient.sync(options) : syncBr(options)),
  };
}

/** Bind every read and write to one tracker without changing global CLI configuration. */
export function scopeBeadsService(
  service: BeadsService,
  cwd: string,
): BeadsService {
  const scoped = <T>(run: () => T): T => withBeadsProjectScope(cwd, run);
  return {
    getTriage: (options) =>
      scoped(() => service.getTriage({ ...options, cwd })),
    getInsights: (options) =>
      scoped(() => service.getInsights({ ...options, cwd })),
    getPlan: (options) => scoped(() => service.getPlan({ ...options, cwd })),
    getGraph: (options) => scoped(() => service.getGraph({ ...options, cwd })),
    ready: (options) => scoped(() => service.ready({ ...options, cwd })),
    blocked: (options) => scoped(() => service.blocked({ ...options, cwd })),
    list: (options) => scoped(() => service.list({ ...options, cwd })),
    show: (ids, options) =>
      scoped(() => service.show(ids, { ...options, cwd })),
    create: (input, options) =>
      scoped(() => service.create(input, { ...options, cwd })),
    update: (ids, input, options) =>
      scoped(() => service.update(ids, input, { ...options, cwd })),
    close: (ids, options) =>
      scoped(() => service.close(ids, { ...options, cwd })),
    addDependency: (id, input, options) =>
      scoped(() => service.addDependency(id, input, { ...options, cwd })),
    syncStatus: (options) =>
      scoped(() => service.syncStatus({ ...options, cwd })),
    sync: (options) => scoped(() => service.sync({ ...options, cwd })),
  };
}
