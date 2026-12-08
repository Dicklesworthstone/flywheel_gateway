/**
 * useDashboard - Hook for managing dashboard state and operations.
 *
 * Provides:
 * - Dashboard CRUD operations
 * - Widget management
 * - Real-time data fetching
 * - Optimistic updates
 */

import type {
  CreateDashboardInput,
  Dashboard,
  DashboardSummary,
  RefreshInterval,
  UpdateDashboardInput,
  Widget,
  WidgetData,
} from "@flywheel/shared";
import { useCallback, useEffect, useRef, useState } from "react";

const API_BASE = "/api/dashboards";

interface UseDashboardOptions {
  autoRefresh?: boolean;
  refreshInterval?: RefreshInterval;
}

interface DashboardState {
  dashboards: DashboardSummary[];
  currentDashboard: Dashboard | null;
  widgetData: Map<string, WidgetData>;
  loading: boolean;
  error: string | null;
  saving: boolean;
}

async function fetchJSON<T>(url: string, options?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...options?.headers,
    },
  });

  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    throw new Error(
      error.error?.message ||
        error.message ||
        `Request failed: ${response.statusText}`,
    );
  }

  if (response.status === 204) return undefined as T;
  const data = await response.json();
  return data && typeof data === "object" && Object.hasOwn(data, "data")
    ? data.data
    : data;
}

function widgetDataKey(dashboardId: string, widget: Widget): string {
  return JSON.stringify([dashboardId, widget.id, widget.type, widget.config]);
}

export function useDashboard(
  dashboardId?: string,
  options: UseDashboardOptions = {},
) {
  "use no memo";

  const { autoRefresh = true, refreshInterval = 60 } = options;

  const [state, setState] = useState<DashboardState>({
    dashboards: [],
    currentDashboard: null,
    widgetData: new Map(),
    loading: false,
    error: null,
    saving: false,
  });

  const refreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const widgetTimersRef = useRef<Map<string, ReturnType<typeof setInterval>>>(
    new Map(),
  );
  const selectionRef = useRef(0);
  const listRequestRef = useRef(0);
  const dashboardRequestRef = useRef<AbortController | null>(null);
  const widgetRequestsRef = useRef(new Map<string, AbortController>());
  const loadedWidgetKeysRef = useRef(new Map<string, string>());
  const pendingWidgetWritesRef = useRef(new Map<string, symbol>());
  const pendingDashboardWriteRef = useRef<symbol | null>(null);

  const cancelWidgetRequests = useCallback(() => {
    widgetRequestsRef.current.forEach((request) => {
      request.abort();
    });
    widgetRequestsRef.current.clear();
  }, []);

  useEffect(
    () => () => {
      selectionRef.current++;
      listRequestRef.current++;
      dashboardRequestRef.current?.abort();
      cancelWidgetRequests();
      pendingWidgetWritesRef.current.clear();
      pendingDashboardWriteRef.current = null;
    },
    [cancelWidgetRequests],
  );

  // Keep a ref to current dashboard to avoid resetting timers on state changes
  const dashboardRef = useRef<Dashboard | null>(null);
  useEffect(() => {
    dashboardRef.current = state.currentDashboard;
  }, [state.currentDashboard]);

  // List all dashboards
  const listDashboards = useCallback(async () => {
    const request = ++listRequestRef.current;
    setState((s) => ({ ...s, loading: true, error: null }));

    try {
      const data = await fetchJSON<DashboardSummary[]>(API_BASE);
      if (request !== listRequestRef.current) return;
      if (!Array.isArray(data))
        throw new Error("The gateway returned an invalid dashboard list.");
      setState((s) => ({
        ...s,
        dashboards: data,
        loading: false,
      }));
    } catch (err) {
      if (request !== listRequestRef.current) return;
      setState((s) => ({
        ...s,
        loading: false,
        error: err instanceof Error ? err.message : "Failed to load dashboards",
      }));
    }
  }, []);

  // Get a specific dashboard
  const getDashboard = useCallback(
    async (id: string) => {
      const selection = ++selectionRef.current;
      dashboardRequestRef.current?.abort();
      const request = new AbortController();
      dashboardRequestRef.current = request;
      cancelWidgetRequests();
      loadedWidgetKeysRef.current.clear();
      pendingWidgetWritesRef.current.clear();
      pendingDashboardWriteRef.current = null;
      dashboardRef.current = null;
      setState((s) => ({
        ...s,
        currentDashboard: null,
        widgetData: new Map(),
        loading: true,
        saving: false,
        error: null,
      }));

      try {
        const dashboard = await fetchJSON<Dashboard>(
          `${API_BASE}/${encodeURIComponent(id)}`,
          { signal: request.signal },
        );
        if (selection !== selectionRef.current || request.signal.aborted)
          return null;
        dashboardRef.current = dashboard;
        setState((s) => ({
          ...s,
          currentDashboard: dashboard,
          loading: false,
        }));
        return dashboard;
      } catch (err) {
        if (selection !== selectionRef.current || request.signal.aborted)
          return null;
        setState((s) => ({
          ...s,
          loading: false,
          error:
            err instanceof Error ? err.message : "Failed to load dashboard",
        }));
        return null;
      }
    },
    [cancelWidgetRequests],
  );

  // Create a new dashboard
  const createDashboard = useCallback(
    async (input: CreateDashboardInput) => {
      const selection = ++selectionRef.current;
      dashboardRequestRef.current?.abort();
      cancelWidgetRequests();
      pendingWidgetWritesRef.current.clear();
      pendingDashboardWriteRef.current = null;
      loadedWidgetKeysRef.current.clear();
      setState((s) => ({ ...s, saving: true, error: null }));

      try {
        const dashboard = await fetchJSON<Dashboard>(API_BASE, {
          method: "POST",
          body: JSON.stringify(input),
        });

        setState((s) => ({
          ...s,
          dashboards: [
            {
              id: dashboard.id,
              name: dashboard.name,
              description: dashboard.description ?? "",
              ownerId: dashboard.ownerId,
              visibility: dashboard.sharing.visibility,
              widgetCount: dashboard.widgets.length,
              createdAt: dashboard.createdAt,
              updatedAt: dashboard.updatedAt,
            },
            ...s.dashboards,
          ],
          currentDashboard:
            selection === selectionRef.current ? dashboard : s.currentDashboard,
          widgetData:
            selection === selectionRef.current ? new Map() : s.widgetData,
          saving: false,
        }));

        return dashboard;
      } catch (err) {
        setState((s) => ({
          ...s,
          saving: false,
          error:
            err instanceof Error ? err.message : "Failed to create dashboard",
        }));
        return null;
      }
    },
    [cancelWidgetRequests],
  );

  // Update a dashboard
  const updateDashboard = useCallback(
    async (id: string, input: UpdateDashboardInput) => {
      const selection = selectionRef.current;
      const write =
        input.widgets !== undefined && state.currentDashboard?.id === id
          ? Symbol(id)
          : null;
      if (write) {
        pendingDashboardWriteRef.current = write;
        cancelWidgetRequests();
      }
      setState((s) => ({ ...s, saving: true, error: null }));

      // Optimistic update
      const previousDashboard = state.currentDashboard;
      if (state.currentDashboard?.id === id) {
        setState((s) => ({
          ...s,
          currentDashboard: s.currentDashboard
            ? {
                ...s.currentDashboard,
                ...input,
                layout: input.layout
                  ? { ...s.currentDashboard.layout, ...input.layout }
                  : s.currentDashboard.layout,
                sharing: input.sharing
                  ? { ...s.currentDashboard.sharing, ...input.sharing }
                  : s.currentDashboard.sharing,
                updatedAt: new Date().toISOString(),
              }
            : null,
        }));
      }

      try {
        const dashboard = await fetchJSON<Dashboard>(`${API_BASE}/${id}`, {
          method: "PUT",
          body: JSON.stringify(input),
        });
        if (
          selection !== selectionRef.current ||
          (write && pendingDashboardWriteRef.current !== write)
        )
          return dashboard;
        if (write) {
          pendingDashboardWriteRef.current = null;
          loadedWidgetKeysRef.current.clear();
        }

        setState((s) => ({
          ...s,
          currentDashboard:
            selection === selectionRef.current && s.currentDashboard?.id === id
              ? dashboard
              : s.currentDashboard,
          dashboards: s.dashboards.map((d) =>
            d.id === id
              ? {
                  ...d,
                  name: dashboard.name,
                  description: dashboard.description ?? "",
                  visibility: dashboard.sharing.visibility,
                  widgetCount: dashboard.widgets.length,
                  updatedAt: dashboard.updatedAt,
                }
              : d,
          ),
          saving: false,
        }));

        return dashboard;
      } catch (err) {
        if (
          selection !== selectionRef.current ||
          (write && pendingDashboardWriteRef.current !== write)
        )
          return null;
        if (write) {
          pendingDashboardWriteRef.current = null;
          loadedWidgetKeysRef.current.clear();
        }
        // Revert optimistic update
        setState((s) => ({
          ...s,
          currentDashboard:
            selection === selectionRef.current && s.currentDashboard?.id === id
              ? previousDashboard
              : s.currentDashboard,
          saving: false,
          error:
            err instanceof Error ? err.message : "Failed to update dashboard",
        }));
        return null;
      }
    },
    [state.currentDashboard, cancelWidgetRequests],
  );

  // Delete a dashboard
  const deleteDashboard = useCallback(async (id: string) => {
    setState((s) => ({ ...s, saving: true, error: null }));

    try {
      await fetchJSON(`${API_BASE}/${id}`, { method: "DELETE" });

      setState((s) => ({
        ...s,
        dashboards: s.dashboards.filter((d) => d.id !== id),
        currentDashboard:
          s.currentDashboard?.id === id ? null : s.currentDashboard,
        saving: false,
      }));

      return true;
    } catch (err) {
      setState((s) => ({
        ...s,
        saving: false,
        error:
          err instanceof Error ? err.message : "Failed to delete dashboard",
      }));
      return false;
    }
  }, []);

  // Duplicate a dashboard
  const duplicateDashboard = useCallback(async (id: string) => {
    setState((s) => ({ ...s, saving: true, error: null }));

    try {
      const dashboard = await fetchJSON<Dashboard>(
        `${API_BASE}/${id}/duplicate`,
        {
          method: "POST",
        },
      );

      setState((s) => ({
        ...s,
        dashboards: [
          {
            id: dashboard.id,
            name: dashboard.name,
            description: dashboard.description ?? "",
            ownerId: dashboard.ownerId,
            visibility: dashboard.sharing.visibility,
            widgetCount: dashboard.widgets.length,
            createdAt: dashboard.createdAt,
            updatedAt: dashboard.updatedAt,
          },
          ...s.dashboards,
        ],
        saving: false,
      }));

      return dashboard;
    } catch (err) {
      setState((s) => ({
        ...s,
        saving: false,
        error:
          err instanceof Error ? err.message : "Failed to duplicate dashboard",
      }));
      return null;
    }
  }, []);

  // Add widget to current dashboard
  const addWidget = useCallback(
    async (widget: Omit<Widget, "id">) => {
      if (!state.currentDashboard) return null;
      const selection = selectionRef.current;
      const dashboardId = state.currentDashboard.id;

      setState((s) => ({ ...s, saving: true, error: null }));

      try {
        // API returns the updated Dashboard, not just the widget
        const updatedDashboard = await fetchJSON<Dashboard>(
          `${API_BASE}/${state.currentDashboard.id}/widgets`,
          {
            method: "POST",
            body: JSON.stringify(widget),
          },
        );

        // Find the newly added widget (it will be the last one)
        const newWidget =
          updatedDashboard.widgets[updatedDashboard.widgets.length - 1];
        if (selection !== selectionRef.current) return newWidget;

        setState((s) => ({
          ...s,
          currentDashboard:
            selection === selectionRef.current &&
            s.currentDashboard?.id === dashboardId
              ? updatedDashboard
              : s.currentDashboard,
          saving: false,
        }));

        return newWidget;
      } catch (err) {
        if (selection !== selectionRef.current) return null;
        setState((s) => ({
          ...s,
          saving: false,
          error: err instanceof Error ? err.message : "Failed to add widget",
        }));
        return null;
      }
    },
    [state.currentDashboard],
  );

  // Update a widget
  const updateWidget = useCallback(
    async (widgetId: string, updates: Partial<Widget>) => {
      if (!state.currentDashboard) return null;
      const selection = selectionRef.current;
      const dashboardId = state.currentDashboard.id;
      const write = Symbol(widgetId);
      pendingWidgetWritesRef.current.set(widgetId, write);
      widgetRequestsRef.current.get(widgetId)?.abort();
      widgetRequestsRef.current.delete(widgetId);

      setState((s) => ({ ...s, saving: true, error: null }));

      // Optimistic update
      const previousDashboard = state.currentDashboard;
      setState((s) => ({
        ...s,
        currentDashboard: s.currentDashboard
          ? {
              ...s.currentDashboard,
              widgets: s.currentDashboard.widgets.map((w) =>
                w.id === widgetId ? { ...w, ...updates } : w,
              ),
            }
          : null,
      }));

      try {
        // API returns the updated Dashboard, not just the widget
        const updatedDashboard = await fetchJSON<Dashboard>(
          `${API_BASE}/${state.currentDashboard.id}/widgets/${widgetId}`,
          {
            method: "PUT",
            body: JSON.stringify(updates),
          },
        );

        // Find the updated widget
        const updatedWidget = updatedDashboard.widgets.find(
          (w) => w.id === widgetId,
        );
        if (
          selection !== selectionRef.current ||
          pendingWidgetWritesRef.current.get(widgetId) !== write
        )
          return updatedWidget ?? null;
        pendingWidgetWritesRef.current.delete(widgetId);
        loadedWidgetKeysRef.current.delete(widgetId);

        setState((s) => ({
          ...s,
          currentDashboard:
            s.currentDashboard?.id === dashboardId
              ? updatedDashboard
              : s.currentDashboard,
          saving: false,
        }));

        return updatedWidget ?? null;
      } catch (err) {
        if (
          selection !== selectionRef.current ||
          pendingWidgetWritesRef.current.get(widgetId) !== write
        )
          return null;
        pendingWidgetWritesRef.current.delete(widgetId);
        loadedWidgetKeysRef.current.delete(widgetId);
        // Revert optimistic update
        setState((s) => ({
          ...s,
          currentDashboard:
            s.currentDashboard?.id === dashboardId
              ? previousDashboard
              : s.currentDashboard,
          saving: false,
          error: err instanceof Error ? err.message : "Failed to update widget",
        }));
        return null;
      }
    },
    [state.currentDashboard],
  );

  // Remove a widget
  const removeWidget = useCallback(
    async (widgetId: string) => {
      if (!state.currentDashboard) return false;
      const selection = selectionRef.current;
      const dashboardId = state.currentDashboard.id;

      setState((s) => ({ ...s, saving: true, error: null }));

      // Optimistic update
      const previousWidgets = state.currentDashboard.widgets;
      setState((s) => ({
        ...s,
        currentDashboard: s.currentDashboard
          ? {
              ...s.currentDashboard,
              widgets: s.currentDashboard.widgets.filter(
                (w) => w.id !== widgetId,
              ),
            }
          : null,
      }));

      try {
        await fetchJSON(
          `${API_BASE}/${state.currentDashboard.id}/widgets/${widgetId}`,
          {
            method: "DELETE",
          },
        );
        if (selection !== selectionRef.current) return true;

        // Clear widget data
        setState((s) => {
          if (
            selection !== selectionRef.current ||
            s.currentDashboard?.id !== dashboardId
          )
            return s;
          const newWidgetData = new Map(s.widgetData);
          newWidgetData.delete(widgetId);
          return { ...s, widgetData: newWidgetData, saving: false };
        });

        return true;
      } catch (err) {
        if (selection !== selectionRef.current) return false;
        // Revert optimistic update
        setState((s) => ({
          ...s,
          currentDashboard:
            selection === selectionRef.current &&
            s.currentDashboard?.id === dashboardId
              ? { ...s.currentDashboard, widgets: previousWidgets }
              : s.currentDashboard,
          saving: false,
          error: err instanceof Error ? err.message : "Failed to remove widget",
        }));
        return false;
      }
    },
    [state.currentDashboard],
  );

  // Fetch widget data
  const fetchWidgetData = useCallback(async (widgetId: string) => {
    const dashboard = dashboardRef.current;
    if (
      !dashboard ||
      pendingDashboardWriteRef.current ||
      pendingWidgetWritesRef.current.has(widgetId)
    )
      return null;
    const widget = dashboard.widgets.find((item) => item.id === widgetId);
    if (!widget) return null;
    const selection = selectionRef.current;
    const key = widgetDataKey(dashboard.id, widget);
    widgetRequestsRef.current.get(widgetId)?.abort();
    const request = new AbortController();
    widgetRequestsRef.current.set(widgetId, request);
    const isCurrent = (current: Dashboard | null) => {
      const currentWidget = current?.widgets.find(
        (item) => item.id === widgetId,
      );
      return (
        selection === selectionRef.current &&
        !pendingDashboardWriteRef.current &&
        !pendingWidgetWritesRef.current.has(widgetId) &&
        widgetRequestsRef.current.get(widgetId) === request &&
        !request.signal.aborted &&
        current?.id === dashboard.id &&
        currentWidget !== undefined &&
        widgetDataKey(current.id, currentWidget) === key
      );
    };

    try {
      const data = await fetchJSON<WidgetData>(
        `${API_BASE}/${encodeURIComponent(dashboard.id)}/widgets/${encodeURIComponent(widgetId)}/data`,
        { signal: request.signal },
      );
      if (!isCurrent(dashboardRef.current)) return null;

      setState((s) => {
        if (!isCurrent(s.currentDashboard)) return s;
        const newWidgetData = new Map(s.widgetData);
        newWidgetData.set(widgetId, data);
        return { ...s, widgetData: newWidgetData };
      });

      return data;
    } catch (err) {
      if (!isCurrent(dashboardRef.current)) return null;
      const errorData: WidgetData = {
        widgetId,
        data: null,
        fetchedAt: new Date().toISOString(),
        error:
          err instanceof Error ? err.message : "Failed to fetch widget data",
      };

      setState((s) => {
        if (!isCurrent(s.currentDashboard)) return s;
        const newWidgetData = new Map(s.widgetData);
        newWidgetData.set(widgetId, errorData);
        return { ...s, widgetData: newWidgetData };
      });

      return errorData;
    }
  }, []);

  // Refresh all widgets
  const refreshAllWidgets = useCallback(async () => {
    const dashboard = dashboardRef.current;
    if (!dashboard) return;

    await Promise.all(
      dashboard.widgets.map((widget) => fetchWidgetData(widget.id)),
    );
  }, [fetchWidgetData]);

  // Toggle favorite
  const toggleFavorite = useCallback(
    async (id: string, isFavorite: boolean) => {
      try {
        if (isFavorite) {
          await fetchJSON(`${API_BASE}/${id}/favorite`, { method: "DELETE" });
        } else {
          await fetchJSON(`${API_BASE}/${id}/favorite`, { method: "POST" });
        }

        setState((s) => ({
          ...s,
          dashboards: s.dashboards.map((d) =>
            d.id === id ? { ...d, isFavorite: !isFavorite } : d,
          ),
        }));

        return true;
      } catch {
        return false;
      }
    },
    [],
  );

  // Update layout positions (bulk widget position update)
  const updateLayout = useCallback(
    async (
      layouts: Array<{
        widgetId: string;
        position: Widget["position"];
      }>,
    ) => {
      if (!state.currentDashboard) return;

      // Optimistic update
      setState((s) => ({
        ...s,
        currentDashboard: s.currentDashboard
          ? {
              ...s.currentDashboard,
              widgets: s.currentDashboard.widgets.map((widget) => {
                const layout = layouts.find((l) => l.widgetId === widget.id);
                return layout
                  ? { ...widget, position: layout.position }
                  : widget;
              }),
            }
          : null,
      }));

      // Send updates to server
      try {
        await Promise.all(
          layouts.map(({ widgetId, position }) =>
            fetchJSON(
              `${API_BASE}/${state.currentDashboard?.id}/widgets/${widgetId}`,
              {
                method: "PUT",
                body: JSON.stringify({ position }),
              },
            ),
          ),
        );
      } catch {
        // Layout changes are typically non-critical - silently fail
        // The optimistic update is already applied, so the UI remains consistent
      }
    },
    [state.currentDashboard],
  );

  // Set up auto-refresh for dashboard
  useEffect(() => {
    if (!autoRefresh || !state.currentDashboard?.id || refreshInterval === 0) {
      return;
    }

    refreshTimerRef.current = setInterval(() => {
      refreshAllWidgets();
    }, refreshInterval * 1000);

    return () => {
      if (refreshTimerRef.current) {
        clearInterval(refreshTimerRef.current);
      }
    };
  }, [
    autoRefresh,
    state.currentDashboard?.id,
    refreshInterval,
    refreshAllWidgets,
  ]);

  // Set up individual widget refresh timers
  useEffect(() => {
    // Clear existing timers
    widgetTimersRef.current.forEach((timer) => {
      clearInterval(timer);
    });
    widgetTimersRef.current.clear();
    const dashboard = state.currentDashboard;
    if (!autoRefresh || !dashboard) return;

    // Set up per-widget timers for widgets with custom intervals
    dashboard.widgets.forEach((widget) => {
      if (widget.refreshInterval && widget.refreshInterval > 0) {
        const timer = setInterval(() => {
          fetchWidgetData(widget.id);
        }, widget.refreshInterval * 1000);

        widgetTimersRef.current.set(widget.id, timer);
      }
    });

    return () => {
      widgetTimersRef.current.forEach((timer) => {
        clearInterval(timer);
      });
    };
  }, [autoRefresh, state.currentDashboard, fetchWidgetData]);

  // Load dashboard on mount if ID provided
  useEffect(() => {
    if (dashboardId) {
      getDashboard(dashboardId);
    }
  }, [dashboardId, getDashboard]);

  // Reload new or reconfigured widgets, and discard data from removed sources.
  useEffect(() => {
    const dashboard = state.currentDashboard;
    const previous = loadedWidgetKeysRef.current;
    const current = new Map(
      dashboard?.widgets.map((widget) => [
        widget.id,
        widgetDataKey(dashboard.id, widget),
      ]) ?? [],
    );
    loadedWidgetKeysRef.current = current;
    for (const [widgetId, request] of widgetRequestsRef.current) {
      if (!current.has(widgetId)) {
        request.abort();
        widgetRequestsRef.current.delete(widgetId);
      }
    }
    setState((s) => {
      if (s.currentDashboard !== dashboard) return s;
      const widgetData = new Map(s.widgetData);
      for (const widgetId of widgetData.keys()) {
        if (
          !current.has(widgetId) ||
          previous.get(widgetId) !== current.get(widgetId)
        )
          widgetData.delete(widgetId);
      }
      return widgetData.size === s.widgetData.size ? s : { ...s, widgetData };
    });
    dashboard?.widgets.forEach((widget) => {
      if (previous.get(widget.id) !== current.get(widget.id))
        void fetchWidgetData(widget.id);
    });
  }, [state.currentDashboard, fetchWidgetData]);

  // Clear error
  const clearError = useCallback(() => {
    setState((s) => ({ ...s, error: null }));
  }, []);

  return {
    // State
    ...state,

    // Dashboard operations
    listDashboards,
    getDashboard,
    createDashboard,
    updateDashboard,
    deleteDashboard,
    duplicateDashboard,

    // Widget operations
    addWidget,
    updateWidget,
    removeWidget,
    updateLayout,

    // Data operations
    fetchWidgetData,
    refreshAllWidgets,

    // Utility
    toggleFavorite,
    clearError,
  };
}

export type UseDashboardReturn = ReturnType<typeof useDashboard>;
