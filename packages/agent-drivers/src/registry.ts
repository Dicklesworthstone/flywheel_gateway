/**
 * Driver Registry - Manages agent driver instances and selection.
 *
 * The registry provides:
 * - Registration of driver factories
 * - Driver selection based on requirements
 * - Automatic driver detection and fallback
 * - Health monitoring for active drivers
 */

import type {
  AgentDriver,
  AgentDriverType,
  DriverCapabilities,
  DriverOptions,
  DriverRegistryEntry,
} from "./interface";
import type { AgentAccountBinding, ModelProvider } from "./types";

/**
 * Requirements for selecting a driver.
 */
export interface DriverRequirements {
  /** Preferred driver type (if available) */
  preferredType?: AgentDriverType;
  /** When false, inspect only the preferred type; never probe or select a fallback. */
  allowFallback?: boolean;
  /** Required capabilities that the driver must support */
  requiredCapabilities?: (keyof DriverCapabilities)[];
  /** Model provider (may influence driver selection) */
  provider?: ModelProvider;
  /** Account identity must be verified by a backend supporting isolated auth. */
  account?: AgentAccountBinding;
}

/**
 * Result of driver selection.
 */
export interface DriverSelectionResult {
  driver: AgentDriver;
  type: AgentDriverType;
  reason: string;
  warnings: string[] | undefined;
}

/**
 * Logger interface for driver operations.
 */
export interface DriverLogger {
  debug(message: string, context?: Record<string, unknown>): void;
  info(message: string, context?: Record<string, unknown>): void;
  warn(message: string, context?: Record<string, unknown>): void;
  error(message: string, context?: Record<string, unknown>): void;
}

/**
 * Default console logger.
 */
const defaultLogger: DriverLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * Registry for managing agent drivers.
 */
export class DriverRegistry {
  private entries = new Map<AgentDriverType, DriverRegistryEntry>();
  private instances = new Map<string, AgentDriver>();
  private pendingInstances = new Map<string, Promise<AgentDriver>>();
  private instanceScopes = new Map<
    string,
    { type: AgentDriverType; provider: ModelProvider | undefined }
  >();
  private logger: DriverLogger;

  constructor(logger: DriverLogger = defaultLogger) {
    this.logger = logger;
  }

  /**
   * Register a driver factory.
   *
   * @param entry - Driver registry entry with factory and capabilities
   */
  register(entry: DriverRegistryEntry): void {
    this.entries.set(entry.type, entry);
    this.logger.info(`Registered driver: ${entry.type}`, {
      description: entry.description,
      capabilities: entry.defaultCapabilities,
    });
  }

  /**
   * Unregister a driver.
   *
   * @param type - Driver type to unregister
   */
  unregister(type: AgentDriverType): void {
    this.entries.delete(type);
    this.logger.info(`Unregistered driver: ${type}`);
  }

  /**
   * Check if a driver type is registered.
   */
  has(type: AgentDriverType): boolean {
    return this.entries.has(type);
  }

  /**
   * Get a driver instance by ID.
   */
  getInstance(driverId: string): AgentDriver | undefined {
    return this.instances.get(driverId);
  }

  /**
   * Snapshot instantiated backends without selecting or health-checking one.
   * Recovery must find the existing session owner, not choose a new backend.
   */
  getInstances(): AgentDriver[] {
    return Array.from(this.instances.values());
  }

  /**
   * Get or create a driver of the specified type.
   *
   * @param type - Driver type to get/create
   * @param options - Options for driver creation
   * @returns The driver instance
   */
  async getDriver(
    type: AgentDriverType,
    options?: DriverOptions,
  ): Promise<AgentDriver> {
    const entry = this.entries.get(type);
    if (!entry) {
      throw new Error(`Driver type not registered: ${type}`);
    }

    const provider = options?.provider ?? entry.defaultProvider;
    if (entry.providerScoped && !provider) {
      throw new Error(`Driver ${type} requires an explicit provider`);
    }
    if (
      provider &&
      entry.supportedProviders &&
      !entry.supportedProviders.includes(provider)
    ) {
      throw new Error(`Driver ${type} does not support provider ${provider}`);
    }
    const scopeProvider = entry.providerScoped ? provider : undefined;
    const driverId =
      options?.driverId ??
      `${type}${scopeProvider ? `-${scopeProvider}` : ""}-default`;
    const scope = this.instanceScopes.get(driverId);
    if (scope && (scope.type !== type || scope.provider !== scopeProvider)) {
      throw new Error(
        `Driver ID ${driverId} already belongs to ${scope.type}${scope.provider ? `/${scope.provider}` : ""}`,
      );
    }

    // Provider-specific adapters must never share a cached or pending instance,
    // including when a caller supplies an explicit instance ID.
    const existing = this.instances.get(driverId);
    if (existing) {
      if (existing.driverType !== type) {
        throw new Error(
          `Driver ID ${driverId} already belongs to ${existing.driverType}`,
        );
      }
      return existing;
    }
    const pending = this.pendingInstances.get(driverId);
    if (pending) {
      const driver = await pending;
      if (driver.driverType !== type) {
        throw new Error(
          `Driver ID ${driverId} already belongs to ${driver.driverType}`,
        );
      }
      return driver;
    }

    // Create new instance
    this.logger.info(`Creating driver instance: ${driverId}`, {
      type,
      provider,
    });
    const creation = Promise.resolve().then(() =>
      entry.factory({ ...options, driverId, ...(provider && { provider }) }),
    );
    this.instanceScopes.set(driverId, { type, provider: scopeProvider });
    this.pendingInstances.set(driverId, creation);
    try {
      const driver = await creation;
      if (this.pendingInstances.get(driverId) === creation) {
        this.instances.set(driverId, driver);
      }
      return driver;
    } finally {
      if (this.pendingInstances.get(driverId) === creation) {
        this.pendingInstances.delete(driverId);
        if (!this.instances.has(driverId)) this.instanceScopes.delete(driverId);
      }
    }
  }

  /**
   * Select the best available driver based on requirements.
   *
   * Selection priority:
   * 1. Preferred type if specified and available
   * 2. SDK driver if capabilities match
   * 3. Claude Code WS driver if capabilities match
   * 4. ACP driver if capabilities match
   * 5. Tmux driver as fallback
   *
   * @param requirements - Driver requirements
   * @param options - Driver options
   * @returns Selection result with driver and reasoning
   */
  async selectDriver(
    requirements: DriverRequirements = {},
    options?: DriverOptions,
  ): Promise<DriverSelectionResult> {
    const {
      preferredType,
      allowFallback = true,
      requiredCapabilities = [],
    } = requirements;
    if (
      requirements.provider &&
      options?.provider &&
      requirements.provider !== options.provider
    ) {
      throw new Error("Driver options do not match the requested provider");
    }
    const provider = requirements.provider ?? options?.provider;
    const account = requirements.account
      ? { ...requirements.account }
      : undefined;
    if (account && provider && account.provider !== provider) {
      throw new Error("Selected account does not match the requested provider");
    }
    const selectedProvider = provider ?? account?.provider;
    const warnings: string[] = [];

    if (!allowFallback && !preferredType) {
      throw new Error(
        "A preferred driver type is required when fallback is disabled",
      );
    }

    // Helper to check if driver meets capability requirements
    const meetsCapabilities = (caps: DriverCapabilities): boolean => {
      return requiredCapabilities.every((cap) => caps[cap]);
    };

    // Try each backend once. A preferred backend still has to support the
    // provider; availability alone cannot make a Claude driver run Codex.
    const selectionOrder = new Set<AgentDriverType>([
      ...(preferredType ? [preferredType] : []),
      ...(allowFallback
        ? (["sdk", "claude_code_ws", "acp", "ntm", "tmux"] as const)
        : []),
    ]);

    for (const type of selectionOrder) {
      if (!this.entries.has(type)) continue;

      const entry = this.entries.get(type)!;
      if (account && !entry.defaultCapabilities.accountIsolation) {
        warnings.push(`Driver ${type} cannot isolate the selected account`);
        continue;
      }
      if (
        selectedProvider &&
        entry.supportedProviders &&
        !entry.supportedProviders.some(
          (supported) => supported === selectedProvider,
        )
      ) {
        warnings.push(
          `Driver ${type} does not support provider ${selectedProvider}`,
        );
        continue;
      }
      if (!meetsCapabilities(entry.defaultCapabilities)) {
        warnings.push(`Driver ${type} lacks required capabilities`);
        continue;
      }

      try {
        const driverOptions = {
          ...options,
          ...(selectedProvider && { provider: selectedProvider }),
        };
        const driver = await this.getDriver(type, driverOptions);
        if (!meetsCapabilities(driver.getCapabilities())) {
          warnings.push(`Driver ${type} lacks required runtime capabilities`);
          continue;
        }
        if (
          account &&
          (!driver.getCapabilities().accountIsolation ||
            !driver.isAccountHealthy)
        ) {
          warnings.push(`Driver ${type} cannot isolate the selected account`);
          continue;
        }
        const healthy = account
          ? await driver.isAccountHealthy!({ ...account })
          : await driver.isHealthy();
        if (healthy) {
          this.logger.info(`Selected driver: ${type}`, {
            action: "select",
            model: selectedProvider ?? "unknown",
            result: type,
            reason: `${type.toUpperCase()} available and healthy`,
          });
          return {
            driver,
            type,
            reason:
              type === preferredType
                ? "Preferred driver type selected"
                : `${type.toUpperCase()} driver selected (healthy, meets capabilities)`,
            warnings: warnings.length > 0 ? warnings : undefined,
          };
        }
        // Allow a later spawn to pick up changed credentials/configuration.
        // Existing sessions retain their exact owner in the agent service.
        const instanceProvider = entry.providerScoped
          ? (selectedProvider ?? entry.defaultProvider)
          : undefined;
        const instanceId =
          options?.driverId ??
          `${type}${instanceProvider ? `-${instanceProvider}` : ""}-default`;
        // One account's expired credentials do not invalidate other sessions
        // or remove their owning backend from recovery's instance inventory.
        if (!account && this.instances.get(instanceId) === driver) {
          this.instances.delete(instanceId);
          this.instanceScopes.delete(instanceId);
        }
        warnings.push(`Driver ${type} is unhealthy`);
      } catch (err) {
        warnings.push(`Failed to initialize ${type} driver: ${err}`);
      }
    }

    throw new Error(
      `No suitable driver found. Requirements: ${JSON.stringify(requirements)}. Warnings: ${warnings.join("; ")}`,
    );
  }

  /**
   * Get all registered driver types.
   */
  getRegisteredTypes(): AgentDriverType[] {
    return Array.from(this.entries.keys());
  }

  /**
   * Get capabilities for a driver type.
   */
  getCapabilities(type: AgentDriverType): DriverCapabilities | undefined {
    return this.entries.get(type)?.defaultCapabilities;
  }

  /**
   * Check health of all active driver instances.
   */
  async checkHealth(): Promise<Map<string, boolean>> {
    const results = new Map<string, boolean>();
    for (const [id, driver] of this.instances) {
      try {
        results.set(id, await driver.isHealthy());
      } catch {
        results.set(id, false);
      }
    }
    return results;
  }

  /**
   * Cleanup all driver instances.
   */
  async cleanup(): Promise<void> {
    this.logger.info("Cleaning up all driver instances");
    this.instances.clear();
    this.pendingInstances.clear();
    this.instanceScopes.clear();
  }
}

// Default singleton registry
let defaultRegistry: DriverRegistry | null = null;

/**
 * Get the default driver registry (singleton).
 */
export function getDriverRegistry(): DriverRegistry {
  if (!defaultRegistry) {
    defaultRegistry = new DriverRegistry();
  }
  return defaultRegistry;
}

/**
 * Set the default driver registry (for testing).
 */
export function setDriverRegistry(registry: DriverRegistry): void {
  defaultRegistry = registry;
}

/**
 * Convenience function to select a driver from the default registry.
 */
export async function selectDriver(
  requirements?: DriverRequirements,
  options?: DriverOptions,
): Promise<DriverSelectionResult> {
  return getDriverRegistry().selectDriver(requirements, options);
}
