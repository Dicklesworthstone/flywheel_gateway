/**
 * Dashboard Service - Manages custom dashboards and widgets.
 *
 * Provides:
 * - CRUD operations for dashboards
 * - Widget data fetching
 * - Permission management
 * - Favorites management
 *
 * Persists data to SQLite via Drizzle ORM.
 */

import {
  type CreateDashboardInput,
  DASHBOARD_DATA_SOURCES,
  type Dashboard,
  type DashboardLayout,
  type DashboardPermission,
  type DashboardPermissionEntry,
  type DashboardSharing,
  type DashboardSummary,
  type DashboardVisibility,
  type DataSourceConfig,
  type RefreshInterval,
  type UpdateDashboardInput,
  type Widget,
  type WidgetData,
} from "@flywheel/shared";
import { and, desc, eq, inArray, or } from "drizzle-orm";
import { ulid } from "ulid";
import { db } from "../db";
import {
  dashboardFavorites,
  dashboardPermissions,
  dashboards,
} from "../db/schema";
import { getLogger } from "../middleware/correlation";

// ============================================================================
// Default Configuration
// ============================================================================

const DEFAULT_LAYOUT_CONFIG: DashboardLayout = {
  columns: 12,
  rowHeight: 80,
  margin: [16, 16],
  containerPadding: [16, 16],
};

const DEFAULT_SHARING_CONFIG: DashboardSharing = {
  visibility: "private",
  viewers: [],
  editors: [],
  requireAuth: true,
  embedEnabled: false,
};

const ALLOWED_REFRESH_INTERVALS = new Set<RefreshInterval>([
  0, 15, 30, 60, 300, 900,
]);

function getWidgetCount(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

function coerceRefreshInterval(value: number): RefreshInterval {
  return ALLOWED_REFRESH_INTERVALS.has(value as RefreshInterval)
    ? (value as RefreshInterval)
    : 60;
}

// ============================================================================
// ID Generation
// ============================================================================

function generateDashboardId(): string {
  return `dash_${ulid()}`;
}

function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 50);
}

function generateEmbedToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ============================================================================
// Helper: Serialization
// ============================================================================

/**
 * Convert DB row to Dashboard object.
 */
function splitPermissions(permissions: DashboardPermissionEntry[]): {
  viewers: string[];
  editors: string[];
} {
  const viewers = new Set<string>();
  const editors = new Set<string>();

  for (const permission of permissions) {
    if (permission.permission === "edit") {
      editors.add(permission.userId);
    } else if (permission.permission === "view") {
      viewers.add(permission.userId);
    }
  }

  return { viewers: [...viewers], editors: [...editors] };
}

function normalizeUserList(list?: string[]): string[] | undefined {
  if (!list) return undefined;
  const unique = new Set<string>();
  for (const raw of list) {
    const value = raw.trim();
    if (value.length > 0) unique.add(value);
  }
  return [...unique];
}

async function syncDashboardPermissions(options: {
  dashboardId: string;
  viewers?: string[];
  editors?: string[];
  grantedBy?: string;
}): Promise<void> {
  const { dashboardId, viewers, editors, grantedBy } = options;

  if (viewers === undefined && editors === undefined) return;

  const normalizedViewers = normalizeUserList(viewers);
  const normalizedEditors = normalizeUserList(editors);
  const existing = await db
    .select()
    .from(dashboardPermissions)
    .where(eq(dashboardPermissions.dashboardId, dashboardId));
  const existingByUser = new Map(
    existing.map((row) => [row.userId, row.permission]),
  );
  const now = new Date();

  const upsertBatch = async (
    userIds: string[] | undefined,
    permission: DashboardPermission,
  ) => {
    if (!userIds || userIds.length === 0) return;
    await db
      .insert(dashboardPermissions)
      .values(
        userIds.map((userId) => ({
          id: `perm_${ulid()}`,
          dashboardId,
          userId,
          permission,
          grantedBy,
          grantedAt: now,
        })),
      )
      .onConflictDoUpdate({
        target: [dashboardPermissions.dashboardId, dashboardPermissions.userId],
        set: { permission, grantedBy, grantedAt: now },
      });
  };

  const deletePermission = async (userId: string) => {
    await db
      .delete(dashboardPermissions)
      .where(
        and(
          eq(dashboardPermissions.dashboardId, dashboardId),
          eq(dashboardPermissions.userId, userId),
        ),
      );
  };

  if (normalizedViewers && normalizedEditors) {
    const desired = new Map<string, DashboardPermission>();
    for (const userId of normalizedViewers) {
      desired.set(userId, "view");
    }
    for (const userId of normalizedEditors) {
      desired.set(userId, "edit");
    }

    for (const row of existing) {
      if (!desired.has(row.userId)) {
        await deletePermission(row.userId);
      }
    }

    const desiredViewers: string[] = [];
    const desiredEditors: string[] = [];
    for (const [userId, permission] of desired) {
      if (permission === "edit") {
        desiredEditors.push(userId);
      } else {
        desiredViewers.push(userId);
      }
    }

    await upsertBatch(desiredViewers, "view");
    await upsertBatch(desiredEditors, "edit");
    return;
  }

  if (normalizedViewers) {
    const viewersSet = new Set(normalizedViewers);
    for (const row of existing) {
      if (row.permission === "view" && !viewersSet.has(row.userId)) {
        await deletePermission(row.userId);
      }
    }

    const viewerUpserts = normalizedViewers.filter(
      (userId) => existingByUser.get(userId) !== "edit",
    );
    await upsertBatch(viewerUpserts, "view");
  }

  if (normalizedEditors) {
    const editorsSet = new Set(normalizedEditors);
    for (const row of existing) {
      if (row.permission === "edit" && !editorsSet.has(row.userId)) {
        await deletePermission(row.userId);
      }
    }

    await upsertBatch(normalizedEditors, "edit");
  }
}

function rowToDashboard(
  row: typeof dashboards.$inferSelect,
  permissions: DashboardPermissionEntry[] = [],
): Dashboard {
  const { viewers, editors } = splitPermissions(permissions);
  const sharing: DashboardSharing = {
    visibility: row.visibility as "private" | "team" | "public",
    viewers,
    editors,
    requireAuth: row.requireAuth ?? true,
    embedEnabled: row.embedEnabled ?? false,
    ...(row.teamId !== null && row.teamId !== undefined
      ? { teamId: row.teamId }
      : {}),
    ...(row.publicSlug !== null && row.publicSlug !== undefined
      ? { publicSlug: row.publicSlug }
      : {}),
    ...(row.embedToken !== null && row.embedToken !== undefined
      ? { embedToken: row.embedToken }
      : {}),
  };

  return {
    id: row.id,
    name: row.name,
    ...(row.description !== null && row.description !== undefined
      ? { description: row.description }
      : {}),
    ownerId: row.ownerId,
    workspaceId: row.workspaceId,
    layout: row.layout as DashboardLayout,
    widgets: row.widgets as Widget[],
    // Reconstruct sharing object
    sharing,
    refreshInterval: coerceRefreshInterval(row.refreshInterval),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ============================================================================
// Dashboard CRUD
// ============================================================================

/**
 * Create a new dashboard.
 */
export async function createDashboard(
  input: CreateDashboardInput,
  ownerId: string,
): Promise<Dashboard> {
  const log = getLogger();
  const id = generateDashboardId();
  const now = new Date();

  const sharing = {
    ...DEFAULT_SHARING_CONFIG,
    ...input.sharing,
  };

  const newDashboard: typeof dashboards.$inferInsert = {
    id,
    name: input.name,
    description: input.description,
    ownerId,
    workspaceId: input.workspaceId ?? "default",
    layout: {
      ...DEFAULT_LAYOUT_CONFIG,
      ...input.layout,
    },
    widgets: input.widgets ?? [],
    // Flatten sharing config to columns
    visibility: sharing.visibility,
    teamId: sharing.teamId,
    publicSlug: sharing.publicSlug,
    requireAuth: sharing.requireAuth,
    embedEnabled: sharing.embedEnabled,
    embedToken: sharing.embedToken,
    refreshInterval: input.refreshInterval ?? 60,
    createdAt: now,
    updatedAt: now,
  };

  await db.insert(dashboards).values(newDashboard);

  if (
    input.sharing?.viewers !== undefined ||
    input.sharing?.editors !== undefined
  ) {
    await syncDashboardPermissions({
      dashboardId: id,
      viewers: sharing.viewers,
      editors: sharing.editors,
      grantedBy: ownerId,
    });
  }

  log.info({ dashboardId: id, name: input.name }, "Dashboard created");

  const created = await getDashboard(id);
  return (
    created ?? rowToDashboard(newDashboard as typeof dashboards.$inferSelect)
  );
}

/**
 * Get a dashboard by ID.
 */
export async function getDashboard(id: string): Promise<Dashboard | undefined> {
  const row = await db
    .select()
    .from(dashboards)
    .where(eq(dashboards.id, id))
    .get();
  if (!row) return undefined;
  const permissions = await listPermissions(row.id);
  return rowToDashboard(row, permissions);
}

/**
 * Get a dashboard by public slug.
 */
export async function getDashboardBySlug(
  slug: string,
): Promise<Dashboard | undefined> {
  const row = await db
    .select()
    .from(dashboards)
    .where(eq(dashboards.publicSlug, slug))
    .get();
  if (!row) return undefined;
  const permissions = await listPermissions(row.id);
  return rowToDashboard(row, permissions);
}

/**
 * Update an existing dashboard.
 */
export async function updateDashboard(
  id: string,
  input: UpdateDashboardInput,
): Promise<Dashboard | undefined> {
  const log = getLogger();
  const existing = await getDashboard(id);

  if (!existing) {
    return undefined;
  }

  const updates: Partial<typeof dashboards.$inferInsert> = {
    updatedAt: new Date(),
  };

  if (input.name !== undefined) updates.name = input.name;
  if (input.description !== undefined) updates.description = input.description;
  if (input.layout !== undefined)
    updates.layout = { ...existing.layout, ...input.layout };
  if (input.widgets !== undefined) updates.widgets = input.widgets;
  if (input.refreshInterval !== undefined)
    updates.refreshInterval = input.refreshInterval;

  if (input.sharing) {
    if (input.sharing.visibility !== undefined)
      updates.visibility = input.sharing.visibility;
    if (input.sharing.teamId !== undefined)
      updates.teamId = input.sharing.teamId;
    if (input.sharing.publicSlug !== undefined)
      updates.publicSlug = input.sharing.publicSlug;
    if (input.sharing.requireAuth !== undefined)
      updates.requireAuth = input.sharing.requireAuth;
    if (input.sharing.embedEnabled !== undefined)
      updates.embedEnabled = input.sharing.embedEnabled;
    if (input.sharing.embedToken !== undefined)
      updates.embedToken = input.sharing.embedToken;
  }

  await db.update(dashboards).set(updates).where(eq(dashboards.id, id));

  const sharingUpdates = input.sharing;
  if (
    sharingUpdates &&
    (sharingUpdates.viewers !== undefined ||
      sharingUpdates.editors !== undefined)
  ) {
    await syncDashboardPermissions({
      dashboardId: id,
      ...(sharingUpdates.viewers !== undefined
        ? { viewers: sharingUpdates.viewers }
        : {}),
      ...(sharingUpdates.editors !== undefined
        ? { editors: sharingUpdates.editors }
        : {}),
    });
  }

  log.info({ dashboardId: id }, "Dashboard updated");

  return getDashboard(id);
}

/**
 * Delete a dashboard.
 */
export async function deleteDashboard(id: string): Promise<boolean> {
  const log = getLogger();
  const result = await db
    .delete(dashboards)
    .where(eq(dashboards.id, id))
    .returning({ id: dashboards.id });

  if (result.length > 0) {
    log.info({ dashboardId: id }, "Dashboard deleted");
    return true;
  }
  return false;
}

/**
 * Duplicate a dashboard.
 */
export async function duplicateDashboard(
  id: string,
  ownerId: string,
  newName?: string,
): Promise<Dashboard | undefined> {
  const original = await getDashboard(id);

  if (!original) {
    return undefined;
  }

  const createInput: CreateDashboardInput = {
    name: newName ?? `${original.name} (Copy)`,
    workspaceId: original.workspaceId,
    layout: original.layout,
    widgets: original.widgets.map((w) => ({
      ...w,
      id: `widget_${ulid()}`,
    })),
    sharing: {
      ...DEFAULT_SHARING_CONFIG,
    },
    refreshInterval: original.refreshInterval,
    ...(original.description !== undefined
      ? { description: original.description }
      : {}),
  };

  return createDashboard(createInput, ownerId);
}

// ============================================================================
// List and Search
// ============================================================================

interface ListDashboardsOptions {
  workspaceId?: string;
  ownerId?: string;
  visibility?: DashboardVisibility;
  userId?: string; // For filtering accessible dashboards
  limit?: number;
  offset?: number;
}

interface ListDashboardsResult {
  items: DashboardSummary[];
  total: number;
}

/**
 * List dashboards with filtering.
 */
export async function listDashboards(
  options: ListDashboardsOptions = {},
): Promise<ListDashboardsResult> {
  const {
    workspaceId,
    ownerId,
    visibility,
    userId,
    limit = 50,
    offset = 0,
  } = options;

  const conditions = [];

  if (workspaceId) {
    conditions.push(eq(dashboards.workspaceId, workspaceId));
  }
  if (ownerId) {
    conditions.push(eq(dashboards.ownerId, ownerId));
  }
  if (visibility) {
    conditions.push(eq(dashboards.visibility, visibility));
  }

  // TODO: Handle userId permission filtering in SQL or post-filter
  // For now, we fetch base list and filter if needed, but SQL filtering is better.
  // Implementing full RBAC in one SQL query requires joining permissions table.

  let query = db.select().from(dashboards).orderBy(desc(dashboards.updatedAt));

  if (conditions.length > 0) {
    query = query.where(and(...conditions)) as typeof query;
  }

  const allRows = await query; // Get all matching base criteria first

  // Post-filter for user access if userId is provided
  let accessibleRows = allRows;
  if (userId) {
    // Get all permissions for this user
    const userPermissions = await db
      .select()
      .from(dashboardPermissions)
      .where(eq(dashboardPermissions.userId, userId));
    const permittedIds = new Set(userPermissions.map((p) => p.dashboardId));

    accessibleRows = allRows.filter((row) => {
      // Owner
      if (row.ownerId === userId) return true;
      // Public
      if (row.visibility === "public") return true;
      // Explicit permission
      if (permittedIds.has(row.id)) return true;
      return false;
    });
  }

  const total = accessibleRows.length;
  const paginated = accessibleRows.slice(offset, offset + limit);

  // Get favorites for user
  const userFavorites = new Set<string>();
  if (userId) {
    const favs = await db
      .select()
      .from(dashboardFavorites)
      .where(eq(dashboardFavorites.userId, userId));
    for (const f of favs) {
      userFavorites.add(f.dashboardId);
    }
  }

  const items: DashboardSummary[] = paginated.map((d) => ({
    id: d.id,
    name: d.name,
    ...(d.description !== null && d.description !== undefined
      ? { description: d.description }
      : {}),
    ownerId: d.ownerId,
    visibility: d.visibility as DashboardVisibility,
    widgetCount: getWidgetCount(d.widgets),
    isFavorite: userFavorites.has(d.id),
    createdAt: d.createdAt.toISOString(),
    updatedAt: d.updatedAt.toISOString(),
  }));

  return { items, total };
}

// ============================================================================
// Permission Management
// ============================================================================

/**
 * Check if a user can access a dashboard.
 */
export async function canUserAccess(
  dashboard: Dashboard,
  userId: string,
): Promise<boolean> {
  if (dashboard.ownerId === userId) return true;
  if (dashboard.sharing.visibility === "public") return true;

  const permissions = await listPermissions(dashboard.id);
  return permissions.some((p) => p.userId === userId);
}

/**
 * Check if a user can edit a dashboard.
 */
export async function canUserEdit(
  dashboard: Dashboard,
  userId: string,
): Promise<boolean> {
  if (dashboard.ownerId === userId) return true;

  const permissions = await listPermissions(dashboard.id);
  return permissions.some(
    (p) => p.userId === userId && p.permission === "edit",
  );
}

/**
 * Grant permission to a user.
 */
export async function grantPermission(
  dashboardId: string,
  userId: string,
  permission: DashboardPermission,
  grantedBy?: string,
): Promise<DashboardPermissionEntry | undefined> {
  const dashboard = await getDashboard(dashboardId);
  if (!dashboard) return undefined;

  const now = new Date();

  await db
    .insert(dashboardPermissions)
    .values({
      id: `perm_${ulid()}`,
      dashboardId,
      userId,
      permission,
      grantedBy,
      grantedAt: now,
    })
    .onConflictDoUpdate({
      target: [dashboardPermissions.dashboardId, dashboardPermissions.userId],
      set: {
        permission,
        grantedBy,
        grantedAt: now,
      },
    });

  return {
    dashboardId,
    userId,
    permission,
    grantedAt: now.toISOString(),
  };
}

/**
 * Revoke permission from a user.
 */
export async function revokePermission(
  dashboardId: string,
  userId: string,
): Promise<boolean> {
  const result = await db
    .delete(dashboardPermissions)
    .where(
      and(
        eq(dashboardPermissions.dashboardId, dashboardId),
        eq(dashboardPermissions.userId, userId),
      ),
    )
    .returning();

  return result.length > 0;
}

/**
 * List permissions for a dashboard.
 */
export async function listPermissions(
  dashboardId: string,
): Promise<DashboardPermissionEntry[]> {
  const rows = await db
    .select()
    .from(dashboardPermissions)
    .where(eq(dashboardPermissions.dashboardId, dashboardId));

  return rows.map((row) => ({
    dashboardId: row.dashboardId,
    userId: row.userId,
    permission: row.permission as DashboardPermission,
    grantedAt: row.grantedAt.toISOString(),
  }));
}

// ============================================================================
// Favorites
// ============================================================================

/**
 * Add a dashboard to user's favorites.
 */
export async function addFavorite(
  userId: string,
  dashboardId: string,
): Promise<boolean> {
  const dashboard = await getDashboard(dashboardId);
  if (!dashboard) return false;

  await db
    .insert(dashboardFavorites)
    .values({
      id: `fav_${ulid()}`,
      userId,
      dashboardId,
      createdAt: new Date(),
    })
    .onConflictDoNothing();

  return true;
}

/**
 * Remove a dashboard from user's favorites.
 */
export async function removeFavorite(
  userId: string,
  dashboardId: string,
): Promise<boolean> {
  const result = await db
    .delete(dashboardFavorites)
    .where(
      and(
        eq(dashboardFavorites.userId, userId),
        eq(dashboardFavorites.dashboardId, dashboardId),
      ),
    )
    .returning();

  return result.length > 0;
}

/**
 * List user's favorite dashboards.
 */
export async function listFavorites(
  userId: string,
): Promise<DashboardSummary[]> {
  const rows = await db
    .select({
      dashboard: dashboards,
    })
    .from(dashboardFavorites)
    .innerJoin(dashboards, eq(dashboardFavorites.dashboardId, dashboards.id))
    .where(
      and(
        eq(dashboardFavorites.userId, userId),
        // A favorite is a bookmark, not a lasting access grant. Evaluate the
        // current audience in the same read so revoked shares stay private.
        or(
          eq(dashboards.ownerId, userId),
          eq(dashboards.visibility, "public"),
          inArray(
            dashboards.id,
            db
              .select({ dashboardId: dashboardPermissions.dashboardId })
              .from(dashboardPermissions)
              .where(eq(dashboardPermissions.userId, userId)),
          ),
        ),
      ),
    );

  return rows.map(({ dashboard }) => ({
    id: dashboard.id,
    name: dashboard.name,
    ...(dashboard.description !== null && dashboard.description !== undefined
      ? { description: dashboard.description }
      : {}),
    ownerId: dashboard.ownerId,
    visibility: dashboard.visibility as DashboardVisibility,
    widgetCount: getWidgetCount(dashboard.widgets),
    isFavorite: true,
    createdAt: dashboard.createdAt.toISOString(),
    updatedAt: dashboard.updatedAt.toISOString(),
  }));
}

// ============================================================================
// Widget Management
// ============================================================================

/**
 * Add a widget to a dashboard.
 */
export async function addWidget(
  dashboardId: string,
  widget: Widget,
): Promise<Dashboard | undefined> {
  const dashboard = await getDashboard(dashboardId);
  if (!dashboard) return undefined;

  const resolvedWidgetId =
    typeof widget.id === "string" && widget.id.trim().length > 0
      ? widget.id
      : `widget_${ulid()}`;

  const widgetWithId: Widget = {
    ...widget,
    id: resolvedWidgetId,
  };

  const newWidgets = [...dashboard.widgets, widgetWithId];

  await db
    .update(dashboards)
    .set({
      widgets: newWidgets,
      updatedAt: new Date(),
    })
    .where(eq(dashboards.id, dashboardId));

  return getDashboard(dashboardId);
}

/**
 * Update a widget in a dashboard.
 */
export async function updateWidget(
  dashboardId: string,
  widgetId: string,
  widgetUpdate: Partial<Widget>,
): Promise<Dashboard | undefined> {
  const dashboard = await getDashboard(dashboardId);
  if (!dashboard) return undefined;

  const widgetIndex = dashboard.widgets.findIndex((w) => w.id === widgetId);
  if (widgetIndex === -1) return undefined;

  const widgets = [...dashboard.widgets];
  const existingWidget = widgets[widgetIndex]!;
  const updatedWidget: Widget = {
    id: widgetUpdate.id ?? existingWidget.id,
    type: widgetUpdate.type ?? existingWidget.type,
    title: widgetUpdate.title ?? existingWidget.title,
    position: widgetUpdate.position ?? existingWidget.position,
    config: widgetUpdate.config ?? existingWidget.config,
  };

  if (widgetUpdate.description !== undefined) {
    if (widgetUpdate.description) {
      updatedWidget.description = widgetUpdate.description;
    }
  } else if (existingWidget.description) {
    updatedWidget.description = existingWidget.description;
  }

  if (widgetUpdate.refreshInterval !== undefined) {
    updatedWidget.refreshInterval = widgetUpdate.refreshInterval;
  } else if (existingWidget.refreshInterval !== undefined) {
    updatedWidget.refreshInterval = existingWidget.refreshInterval;
  }
  widgets[widgetIndex] = updatedWidget;

  await db
    .update(dashboards)
    .set({
      widgets,
      updatedAt: new Date(),
    })
    .where(eq(dashboards.id, dashboardId));

  return getDashboard(dashboardId);
}

/**
 * Remove a widget from a dashboard.
 */
export async function removeWidget(
  dashboardId: string,
  widgetId: string,
): Promise<Dashboard | undefined> {
  const dashboard = await getDashboard(dashboardId);
  if (!dashboard) return undefined;

  const newWidgets = dashboard.widgets.filter((w) => w.id !== widgetId);

  await db
    .update(dashboards)
    .set({
      widgets: newWidgets,
      updatedAt: new Date(),
    })
    .where(eq(dashboards.id, dashboardId));

  return getDashboard(dashboardId);
}

// ============================================================================
// Sharing
// ============================================================================

/**
 * Update sharing settings for a dashboard.
 */
export async function updateSharing(
  dashboardId: string,
  sharing: Partial<DashboardSharing>,
): Promise<Dashboard | undefined> {
  const dashboard = await getDashboard(dashboardId);
  if (!dashboard) return undefined;

  const updates: Partial<typeof dashboards.$inferInsert> = {
    updatedAt: new Date(),
  };

  if (sharing.visibility !== undefined) updates.visibility = sharing.visibility;
  if (sharing.teamId !== undefined) updates.teamId = sharing.teamId;

  if (
    sharing.visibility === "public" &&
    !dashboard.sharing.publicSlug &&
    !sharing.publicSlug
  ) {
    updates.publicSlug = `${generateSlug(dashboard.name)}-${ulid().slice(-6).toLowerCase()}`;
  } else if (sharing.publicSlug !== undefined) {
    updates.publicSlug = sharing.publicSlug;
  }

  if (sharing.requireAuth !== undefined)
    updates.requireAuth = sharing.requireAuth;

  if (sharing.embedEnabled !== undefined)
    updates.embedEnabled = sharing.embedEnabled;
  if (
    sharing.embedEnabled &&
    !dashboard.sharing.embedToken &&
    !sharing.embedToken
  ) {
    updates.embedToken = generateEmbedToken();
  } else if (sharing.embedToken !== undefined) {
    updates.embedToken = sharing.embedToken;
  }

  await db
    .update(dashboards)
    .set(updates)
    .where(eq(dashboards.id, dashboardId));

  if (sharing.viewers !== undefined || sharing.editors !== undefined) {
    await syncDashboardPermissions({
      dashboardId,
      ...(sharing.viewers !== undefined ? { viewers: sharing.viewers } : {}),
      ...(sharing.editors !== undefined ? { editors: sharing.editors } : {}),
      grantedBy: dashboard.ownerId,
    });
  }

  return getDashboard(dashboardId);
}

// ============================================================================
// Widget Data Fetching
// ============================================================================

export type WidgetSourceReader = (path: string) => Promise<Response>;

class WidgetSourceError extends Error {}

/**
 * Fetch data for a widget.
 */
export async function fetchWidgetData(
  dashboardId: string,
  widgetId: string,
  readSource?: WidgetSourceReader,
): Promise<WidgetData> {
  const dashboard = await getDashboard(dashboardId);

  if (!dashboard) {
    return {
      widgetId,
      data: null,
      fetchedAt: new Date().toISOString(),
      error: "Dashboard not found",
    };
  }

  const widget = dashboard.widgets.find((w) => w.id === widgetId);

  if (!widget) {
    return {
      widgetId,
      data: null,
      fetchedAt: new Date().toISOString(),
      error: "Widget not found",
    };
  }

  try {
    return {
      widgetId,
      data: await resolveWidgetData(widget, readSource),
      fetchedAt: new Date().toISOString(),
    };
  } catch (error) {
    if (!(error instanceof WidgetSourceError)) {
      getLogger().warn(
        { err: error, dashboardId, widgetId },
        "Widget source failed",
      );
    }
    return {
      widgetId,
      data: null,
      fetchedAt: new Date().toISOString(),
      error:
        error instanceof WidgetSourceError
          ? error.message
          : "The widget data source is unavailable. Try refreshing it.",
    };
  }
}

function sourceObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new WidgetSourceError(
      "The data source returned an invalid response.",
    );
  }
  return value as Record<string, unknown>;
}

function sourceRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new WidgetSourceError("The data source returned an invalid list.");
  }
  return value.map(sourceObject);
}

function sourceNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new WidgetSourceError("The data source returned an invalid metric.");
  }
  return value;
}

function sourceString(value: unknown): string {
  if (typeof value !== "string") {
    throw new WidgetSourceError("The data source returned an invalid record.");
  }
  return value;
}

function widgetSourceUrl(widget: Widget): URL {
  const config = widget.config.dataSource;
  const endpoint = config.endpoint ?? "";
  if (config.type !== "api" || !endpoint.startsWith("/api/")) {
    throw new WidgetSourceError(
      "Choose a supported live data source in the widget settings.",
    );
  }
  const url = new URL(endpoint, "http://dashboard.local");
  if (
    url.origin !== "http://dashboard.local" ||
    url.hash ||
    !DASHBOARD_DATA_SOURCES.some(
      (source) =>
        source.endpoint === url.pathname &&
        source.widgetTypes.includes(widget.type),
    )
  ) {
    throw new WidgetSourceError(
      "This source is not supported for this widget type.",
    );
  }
  for (const [key, value] of Object.entries(config.filters ?? {})) {
    if (value === undefined || value === null) continue;
    if (!["string", "number", "boolean"].includes(typeof value)) {
      throw new WidgetSourceError(`The ${key} filter must be a single value.`);
    }
    url.searchParams.set(key, String(value));
  }
  applyWidgetTimeRange(url, config.timeRange);
  const path = url.pathname;
  const allowed = path.startsWith("/api/cost-analytics/")
    ? path.endsWith("/budget-statuses")
      ? []
      : [
          "organizationId",
          "projectId",
          "since",
          "until",
          ...(path.endsWith("/summary") ? ["agentId"] : []),
          ...(path.endsWith("/hourly") ? ["hours"] : []),
          ...(path.endsWith("/daily") ? ["days"] : []),
        ]
    : path.startsWith("/api/analytics/")
      ? ["period"]
      : path === "/api/notifications"
        ? [
            "recipient_id",
            "category",
            "priority",
            "status",
            "since",
            "until",
            "limit",
            "starting_after",
            "ending_before",
          ]
        : path === "/api/audit"
          ? [
              "actorId",
              "action",
              "resourceType",
              "resourceId",
              "status",
              "startDate",
              "endDate",
              "limit",
              "offset",
              "sort",
              "correlationId",
            ]
          : path === "/api/beads"
            ? [
                "status",
                "type",
                "assignee",
                "unassigned",
                "priority",
                "label",
                "all",
                "limit",
                "sort",
                "reverse",
                "titleContains",
              ]
            : path === "/api/agents"
              ? [
                  "state",
                  "driver",
                  "runtimeAvailable",
                  "createdAfter",
                  "createdBefore",
                  "limit",
                  "cursor",
                ]
              : [];
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key))
      throw new WidgetSourceError(
        `The ${key} filter is not supported by this source.`,
      );
  }
  for (const [key, max, fallback] of [
    ["limit", 200, 50],
    ["hours", 744, 24],
    ["days", 366, 30],
  ] as const) {
    if (!allowed.includes(key)) continue;
    const value = Number(url.searchParams.get(key) ?? fallback);
    if (!Number.isInteger(value) || value < 1 || value > max) {
      throw new WidgetSourceError(`${key} must be between 1 and ${max}.`);
    }
    url.searchParams.set(key, String(value));
  }
  for (const key of ["since", "until", "startDate", "endDate"]) {
    const value = url.searchParams.get(key);
    if (value !== null && Number.isNaN(Date.parse(value)))
      throw new WidgetSourceError(`The ${key} date is invalid.`);
  }
  const start =
    url.searchParams.get("since") ?? url.searchParams.get("startDate");
  const end = url.searchParams.get("until") ?? url.searchParams.get("endDate");
  if (start && end && Date.parse(start) > Date.parse(end))
    throw new WidgetSourceError("The time range ends before it starts.");
  if (path.includes("/trends/")) {
    const hourly = path.endsWith("/hourly");
    const unit = hourly ? 3_600_000 : 86_400_000;
    const max = hourly ? 744 : 366;
    const now = Date.now();
    const effectiveStart = start
      ? Date.parse(start)
      : now - Number(url.searchParams.get(hourly ? "hours" : "days")) * unit;
    const effectiveEnd = end ? Date.parse(end) : now;
    if (
      effectiveEnd < effectiveStart ||
      effectiveEnd - effectiveStart > max * unit
    ) {
      throw new WidgetSourceError(
        `Choose a time range of at most ${max} ${hourly ? "hours" : "days"}.`,
      );
    }
  }
  return url;
}

function applyWidgetTimeRange(
  url: URL,
  range: DataSourceConfig["timeRange"],
): void {
  if (!range) return;
  if (url.pathname.startsWith("/api/analytics/")) {
    if (!["1h", "24h", "7d", "30d"].includes(range.preset))
      throw new WidgetSourceError(
        "This source supports 1h, 24h, 7d and 30d time ranges.",
      );
    url.searchParams.set("period", range.preset);
    return;
  }
  const durations = {
    "15m": 900_000,
    "1h": 3_600_000,
    "6h": 21_600_000,
    "24h": 86_400_000,
    "7d": 604_800_000,
    "30d": 2_592_000_000,
  };
  const end = range.preset === "custom" ? range.end : new Date().toISOString();
  const duration =
    range.preset === "custom" ? undefined : durations[range.preset];
  const start =
    range.preset === "custom"
      ? range.start
      : duration
        ? new Date(Date.now() - duration).toISOString()
        : undefined;
  if (!start || !end)
    throw new WidgetSourceError(
      "Choose a valid start and end for this time range.",
    );
  url.searchParams.set(
    url.pathname === "/api/audit" ? "startDate" : "since",
    start,
  );
  url.searchParams.set(
    url.pathname === "/api/audit" ? "endDate" : "until",
    end,
  );
  if (url.pathname.endsWith("/hourly"))
    url.searchParams.set(
      "hours",
      String(Math.ceil((Date.parse(end) - Date.parse(start)) / 3_600_000)),
    );
  if (url.pathname.endsWith("/daily"))
    url.searchParams.set(
      "days",
      String(Math.ceil((Date.parse(end) - Date.parse(start)) / 86_400_000)),
    );
}

async function resolveWidgetData(
  widget: Widget,
  readSource?: WidgetSourceReader,
): Promise<unknown> {
  if (widget.type === "text")
    return { content: widget.config.customOptions?.["content"] ?? "" };
  if (widget.type === "iframe")
    return { url: widget.config.customOptions?.["url"] ?? "" };
  if (widget.config.dataSource.type === "static") {
    return (
      widget.config.customOptions?.["staticData"] ??
      widget.config.dataSource.filters?.["data"] ??
      null
    );
  }
  const url = widgetSourceUrl(widget);
  if (!readSource)
    throw new WidgetSourceError("The live data source is not connected.");
  const response = await readSource(`${url.pathname}${url.search}`);
  if (!response.ok)
    throw new WidgetSourceError(
      `The data source returned HTTP ${response.status}. Check your access and source availability.`,
    );
  const envelope = sourceObject(await response.json());
  const data = Object.hasOwn(envelope, "data") ? envelope["data"] : envelope;
  const path = url.pathname;
  if (path === "/api/analytics/fleet")
    return {
      value: sourceNumber(sourceObject(data)["totalAgents"]),
      label: "Total agents",
    };
  if (path === "/api/cost-analytics/summary")
    return {
      value: sourceNumber(sourceObject(data)["totalCostUnits"]) / 100_000,
      label: "Recorded spend",
      unit: "USD",
    };
  if (path === "/api/agents/health-scores") {
    const scores = sourceRows(data);
    if (!scores.length) return null;
    return {
      value:
        scores.reduce((sum, row) => sum + sourceNumber(row["score"]), 0) /
        scores.length,
      label:
        envelope["hasMore"] === true
          ? `Average health (${scores.length} reported agents)`
          : "Average agent health",
      unit: "/100",
    };
  }
  if (path.includes("/trends/")) {
    const points = sourceRows(data).map((row) => ({
      x: sourceString(row["hour"] ?? row["date"]),
      y: sourceNumber(row["costUnits"]) / 100_000,
    }));
    if (widget.type === "heatmap") {
      // One cell per reported hour; no invented zeroes outside the source range.
      return {
        columnLabels: ["Spend (USD)"],
        rows: points.map((point) => ({
          label: point.x,
          cells: [{ value: point.y }],
        })),
        showValues: true,
      };
    }
    return {
      series: [{ name: "Spend (USD)", data: points }],
      xAxisLabel: "Time (UTC)",
      yAxisLabel: "USD",
    };
  }
  if (path === "/api/analytics/models")
    return {
      items: sourceRows(sourceObject(data)["models"]).map((row) => ({
        label: sourceString(row["model"]),
        value: sourceNumber(row["tasksCompleted"]),
      })),
    };
  if (path.includes("/breakdown/"))
    return {
      items: sourceRows(sourceObject(data)["items"]).map((row) => ({
        label: sourceString(row["label"]),
        value: sourceNumber(row["totalCostUnits"]) / 100_000,
      })),
      horizontal: widget.type === "cost-breakdown",
    };
  if (path === "/api/cost-analytics/budget-statuses") {
    const budgets = sourceRows(data).map((row) => ({
      value: sourceNumber(row["usedPercent"]),
      label: sourceString(row["budgetName"]),
    }));
    budgets.sort((a, b) => b.value - a.value);
    return budgets[0] ? { ...budgets[0], min: 0, max: 100, unit: "%" } : null;
  }
  if (path === "/api/agents") {
    const agents = sourceRows(data).slice(0, 200);
    if (widget.type === "table")
      return {
        columns: [
          { key: "name", label: "Agent" },
          { key: "state", label: "State" },
          { key: "driver", label: "Driver" },
          { key: "lastActivityAt", label: "Last activity" },
        ],
        rows: agents.map((row) => ({
          name: row["name"] ?? sourceString(row["agentId"]),
          state: sourceString(row["state"]),
          driver: row["driver"],
          lastActivityAt: row["lastActivityAt"],
        })),
        sortable: true,
      };
    return {
      agents: agents.map((row) => {
        const state = sourceString(row["state"]);
        return {
          id: sourceString(row["agentId"]),
          name: row["name"] ?? row["agentId"],
          status:
            row["runtimeAvailable"] === false
              ? "offline"
              : ["error", "failed", "stalled"].includes(state)
                ? "error"
                : ["working", "running", "thinking", "tool_calling"].includes(
                      state,
                    )
                  ? "active"
                  : ["idle", "waiting_input"].includes(state)
                    ? "idle"
                    : "offline",
          ...(typeof row["lastActivityAt"] === "string"
            ? { lastActivity: row["lastActivityAt"] }
            : {}),
        };
      }),
    };
  }
  if (path === "/api/beads")
    return {
      columns: [
        { key: "id", label: "ID" },
        { key: "title", label: "Title" },
        { key: "status", label: "Status" },
        { key: "priority", label: "Priority" },
      ],
      rows: sourceRows(sourceObject(data)["beads"])
        .slice(0, 200)
        .map((row) => ({
          id: sourceString(row["id"]),
          title: sourceString(row["title"]),
          status: sourceString(row["status"]),
          priority: row["priority"],
        })),
      sortable: true,
    };
  if (path === "/api/audit")
    return {
      events: sourceRows(sourceObject(data)["events"])
        .slice(0, 200)
        .map((row) => ({
          id: sourceString(row["id"]),
          type: sourceString(row["action"]),
          title: `${sourceString(row["action"])} on ${sourceString(row["resourceType"])}`,
          description: row["resource"],
          timestamp: sourceString(row["createdAt"]),
          severity: row["outcome"] === "failure" ? "error" : "info",
        })),
    };
  if (path === "/api/notifications")
    return {
      events: sourceRows(data)
        .slice(0, 200)
        .map((row) => ({
          id: sourceString(row["id"]),
          type: sourceString(row["type"]),
          title: sourceString(row["title"]),
          description: row["body"],
          timestamp: sourceString(row["createdAt"]),
          severity:
            row["priority"] === "urgent"
              ? "error"
              : row["priority"] === "high"
                ? "warning"
                : "info",
        })),
    };
  throw new WidgetSourceError(
    "This data source has no compatible widget adapter.",
  );
}

// ============================================================================
// Stats
// ============================================================================

/**
 * Get dashboard statistics.
 */
export async function getDashboardStats(): Promise<{
  totalDashboards: number;
  byVisibility: Record<string, number>;
  totalWidgets: number;
  averageWidgetsPerDashboard: number;
}> {
  const allDashboards = await db.select().from(dashboards);

  const byVisibility: Record<DashboardVisibility, number> = {
    private: 0,
    team: 0,
    public: 0,
  };

  let totalWidgets = 0;

  for (const dashboard of allDashboards) {
    const visibility = dashboard.visibility as DashboardVisibility;
    byVisibility[visibility] = (byVisibility[visibility] ?? 0) + 1;
    totalWidgets += getWidgetCount(dashboard.widgets);
  }

  return {
    totalDashboards: allDashboards.length,
    byVisibility,
    totalWidgets,
    averageWidgetsPerDashboard:
      allDashboards.length > 0 ? totalWidgets / allDashboards.length : 0,
  };
}

// ============================================================================
// Testing Utilities
// ============================================================================

/**
 * Toggle favorite status for a dashboard.
 */
export async function toggleFavorite(
  dashboardId: string,
  userId: string,
): Promise<boolean> {
  const existing = await db
    .select()
    .from(dashboardFavorites)
    .where(
      and(
        eq(dashboardFavorites.userId, userId),
        eq(dashboardFavorites.dashboardId, dashboardId),
      ),
    )
    .get();

  if (existing) {
    await removeFavorite(userId, dashboardId);
    return false;
  } else {
    const added = await addFavorite(userId, dashboardId);
    return added;
  }
}

/**
 * Clear all stores (for testing only).
 */
export async function clearDashboardStore(): Promise<void> {
  await db.delete(dashboardFavorites);
  await db.delete(dashboardPermissions);
  await db.delete(dashboards);
}
