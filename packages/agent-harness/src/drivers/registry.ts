import type {
  AgentRole,
  ProtocolDriverType,
  RoleHarnessBinding,
  RuntimeProfile,
} from '@multiops/contracts';
import type {
  AgentHarnessInstance,
  AgentHarnessRegistry,
  HarnessProtocolDriver,
} from '@multiops/stage2-spi';
import { resolveRuntimeProfile } from '../presets.js';
import { AcpProtocolDriver } from './acp-driver.js';
import { AppServerProtocolDriver } from './app-server-driver.js';
import type { DriverOptions } from './base.js';
import { DirectLlmApiProtocolDriver } from './direct-llm-api-driver.js';
import { JsonlCliProtocolDriver } from './jsonl-cli-driver.js';
import { StreamJsonProtocolDriver } from './stream-json-driver.js';

/**
 * Registry of protocol drivers (pre-populated with the 5 core drivers and extensible with 'custom').
 */
export class HarnessDriverRegistry {
  private readonly drivers = new Map<ProtocolDriverType, HarnessProtocolDriver>();

  constructor(options: DriverOptions = {}) {
    this.registerDriver(new AcpProtocolDriver(options));
    this.registerDriver(new StreamJsonProtocolDriver(options));
    this.registerDriver(new AppServerProtocolDriver(options));
    this.registerDriver(new JsonlCliProtocolDriver(options));
    this.registerDriver(new DirectLlmApiProtocolDriver(options));
  }

  registerDriver(driver: HarnessProtocolDriver): this {
    this.drivers.set(driver.protocolDriver, driver);
    return this;
  }

  getDriver(protocolDriver: ProtocolDriverType): HarnessProtocolDriver | undefined {
    return this.drivers.get(protocolDriver);
  }

  requireDriver(protocolDriver: ProtocolDriverType): HarnessProtocolDriver {
    const driver = this.drivers.get(protocolDriver);
    if (!driver) {
      throw new Error(
        `No HarnessProtocolDriver registered for protocol "${protocolDriver}"`,
      );
    }
    return driver;
  }

  listDrivers(): readonly HarnessProtocolDriver[] {
    return Array.from(this.drivers.values());
  }

  createInstance(instanceId: string, profile: RuntimeProfile): AgentHarnessInstance {
    const driver = this.requireDriver(profile.protocolDriver);
    return driver.createInstance(instanceId, profile);
  }
}

export interface DefaultAgentHarnessRegistryOptions {
  driverRegistry?: HarnessDriverRegistry;
  customProfiles?: Record<string, RuntimeProfile> | readonly RuntimeProfile[];
}

/**
 * Resolves and caches AgentHarnessInstance objects for configured RoleHarnessBindings.
 */
export class DefaultAgentHarnessRegistry implements AgentHarnessRegistry {
  private readonly driverRegistry: HarnessDriverRegistry;
  private readonly instancesById = new Map<string, AgentHarnessInstance>();
  private readonly roleToInstanceId = new Map<string, string>();

  constructor(
    bindings: readonly RoleHarnessBinding[],
    options: DefaultAgentHarnessRegistryOptions = {},
  ) {
    this.driverRegistry = options.driverRegistry ?? new HarnessDriverRegistry();
    for (const binding of bindings) {
      const profile = resolveRuntimeProfile(binding, options.customProfiles);
      let instance = this.instancesById.get(binding.instanceId);
      if (!instance) {
        instance = this.driverRegistry.createInstance(binding.instanceId, profile);
        this.instancesById.set(binding.instanceId, instance);
      }
      this.roleToInstanceId.set(binding.role, binding.instanceId);
    }
  }

  resolveForRole(role: AgentRole | (string & {})): AgentHarnessInstance {
    const instanceId = this.roleToInstanceId.get(role);
    if (!instanceId) {
      throw new Error(`No AgentHarnessInstance bound to role "${role}"`);
    }
    return this.require(instanceId);
  }

  get(instanceId: string): AgentHarnessInstance | undefined {
    return this.instancesById.get(instanceId);
  }

  require(instanceId: string): AgentHarnessInstance {
    const instance = this.instancesById.get(instanceId);
    if (!instance) {
      throw new Error(`No AgentHarnessInstance registered with id "${instanceId}"`);
    }
    return instance;
  }

  list(): readonly AgentHarnessInstance[] {
    return Array.from(this.instancesById.values());
  }
}
