/**
 * 运行时工具注册表：主程序唯一的工具名单来源。
 *
 * 不再用任何硬编码工具名字面量列表。插件通过 registerTool() 注册；旧插件没注册也能
 * 由兼容层的 ensure() 惰性登记后统一查询。顺序稳定（插入序），重复注册/缺名明确报错，
 * 不静默失败也不让宿主崩溃（调用方捕获后可降级为 warn）。
 */

import { BUILTIN_TOOL_METADATA, mergeToolTrait, BASIC_TOOL_PREFIX_SET, AUTOPICK_EXCLUDE_PREFIX_SET, AUTOPICK_EXCLUDE_EXACT_SET, type ToolTrait, type ToolRole } from './tool-catalog.js';

/** 注册表条目：定义 + 启发式提示 + 注册顺序。 */
export type ToolRegistryEntry = {
  /** 工具名。 */
  name: string;
  /** 原始工具定义（插件注册时提供）。 */
  definition: unknown;
  /** 合并后的启发式元数据。 */
  trait: ToolTrait;
  /** 是否由插件显式 registerTool() 注册。 */
  explicit: boolean;
  /** 兼容层惰性登记（旧插件未调用 registerTool）。 */
  legacy: boolean;
  /** 注册序号，用于稳定排序与顺序断言。 */
  order: number;
};

/** 注册定义。 */
export type ToolRegistration = {
  name: string;
  definition?: unknown;
  trait?: ToolTrait;
  /** 是否强制严格：重复注册抛错而不是 warn。默认 true。 */
  strict?: boolean;
};

/** 注册/注销时抛出的明确错误，便于调用方捕获并降级为告警。 */
export class ToolRegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolRegistryError';
  }
}

/** 注销/移除的处置器。 */
export type Disposer = () => void;

/** 注册表：注册、注销、查询、枚举，顺序稳定。 */
export class ToolRegistry {
  private entries = new Map<string, ToolRegistryEntry>();
  private seq = 0;

  /** 注册一条工具。重复注册或缺名时明确抛错（调用方捕获降级 warn），不静默。 */
  register(registration: ToolRegistration): Disposer {
    const name = registration.name;
    if (!name || typeof name !== 'string') throw new ToolRegistryError('tool registry: register() requires a non-empty string name');
    if (this.entries.has(name)) {
      const err = new ToolRegistryError(`tool registry: duplicate registration of tool ${name} (first registered at order ${this.entries.get(name)!.order})`);
      if (registration.strict !== false) throw err;
      return () => {};
    }
    const trait = mergeToolTrait(name, registration.trait);
    const entry: ToolRegistryEntry = {
      name,
      definition: registration.definition,
      trait,
      explicit: true,
      legacy: false,
      order: this.seq++,
    };
    this.entries.set(name, entry);
    return () => this.unregister(name);
  }

  /**
   * 兼容层：惰性登记一个尚未注册的工具。旧插件不调用 registerTool() 也能被识别和调用。
   * 已存在则原样返回（不覆盖显式注册，不重复计数）。返回的条目用于统一查询。
   */
  ensure(name: string): ToolRegistryEntry {
    if (!name || typeof name !== 'string') throw new ToolRegistryError('tool registry: ensure() requires a non-empty string name');
    const existing = this.entries.get(name);
    if (existing) return existing;
    const entry: ToolRegistryEntry = {
      name,
      definition: undefined,
      trait: mergeToolTrait(name, undefined),
      explicit: false,
      legacy: true,
      order: this.seq++,
    };
    this.entries.set(name, entry);
    return entry;
  }

  /** 注销一个工具，返回是否成功；未注册则返回 false（不抛错，避免宿主崩溃）。 */
  unregister(name: string): boolean {
    return this.entries.delete(name);
  }

  /** 查询条目，未注册返回 undefined。 */
  get(name: string): ToolRegistryEntry | undefined {
    return this.entries.get(name);
  }

  /** 是否存在。 */
  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** 按注册顺序枚举全部条目。 */
  list(): readonly ToolRegistryEntry[] {
    return [...this.entries.values()];
  }

  /** 按注册顺序枚举全部名字。 */
  names(): readonly string[] {
    return [...this.entries.keys()];
  }

  /** 条目数。 */
  get size(): number {
    return this.entries.size;
  }

  /** 清空注册表（仅测试/重置用）。 */
  clear(): void {
    this.entries.clear();
    this.seq = 0;
  }

  /** 取某条工具合并后的启发式元数据，未注册用内置表兜底。 */
  traitFor(name: string): ToolTrait {
    return this.entries.get(name)?.trait ?? mergeToolTrait(name, undefined);
  }

  /** 是否带某角色（self/context/core/autopick/autopick-exclude）。 */
  hasRole(name: string, role: ToolRole): boolean {
    return this.traitFor(name).roles?.includes(role) ?? false;
  }

  /** 合并式标记角色：幂等，适合内置工具/基础设施的启动登记。 */
  markRoles(name: string, roles: ToolRole[]): void {
    const entry = this.ensure(name);
    entry.trait = mergeToolTrait(name, { ...entry.trait, roles: [...new Set([...(entry.trait.roles ?? []), ...roles])] });
  }

  /** 幂等写入工具定义（供插件注册时附带定义，不触发重复注册错误）。 */
  setDefinition(name: string, definition: unknown): void {
    const entry = this.ensure(name);
    entry.definition = definition;
  }

  /** 整体替换角色（保留内置 core/autopick 等其它元数据，只精确控制指定角色）。 */
  setRoles(name: string, roles: ToolRole[]): void {
    const entry = this.ensure(name);
    entry.trait = { ...entry.trait, roles: [...new Set(roles)] };
  }

  /**
   * 自动补核心集：从给定可放行集合中按注册顺序 + 优先级挑选可自动补的基础工具。
   * 精确名优先（注册表里带 autopick 的条目），其次按声明式前缀匹配未注册的工作工具。
   * 排除 autopick-exclude、SELF/CONTEXT、未注册工具，不超过 limit。
   */
  autopicks(restrictable: Set<string>, limit: number): string[] {
    const picked: string[] = [];
    const take = (name: string): void => {
      if (picked.length >= limit) return;
      if (picked.includes(name)) return;
      if (!restrictable.has(name)) return;
      const trait = this.traitFor(name);
      if (trait.roles?.includes('self') || trait.roles?.includes('context')) return;
      if (trait.roles?.includes('autopick-exclude') || trait.autopickExclude) return;
      if (AUTOPICK_EXCLUDE_EXACT_SET.has(name)) return;
      if ([...AUTOPICK_EXCLUDE_PREFIX_SET].some((p) => name.startsWith(p))) return;
      picked.push(name);
    };
    // 1) 注册表里带 autopick 的精确名，按注册顺序 + 优先级。
    const prioritized = this.list()
      .filter(e => e.trait.autopick)
      .sort((a, b) => (a.trait.autopickPriority ?? 0) - (b.trait.autopickPriority ?? 0) || a.order - b.order);
    for (const entry of prioritized) take(entry.name);
    // 2) 未注册但按工作前缀匹配的工具（旧插件未 registerTool 的兼容路径）。
    if (picked.length < limit) {
      const names = [...restrictable].sort();
      for (const prefix of BASIC_TOOL_PREFIX_SET) {
        for (const name of names) {
          if (picked.length >= limit) break;
          if (name.startsWith(prefix)) take(name);
        }
        if (picked.length >= limit) break;
      }
    }
    return picked;
  }

  /** 默认核心候选：按注册表里带 core 角色的条目、按注册顺序返回。 */
  coreCandidates(): string[] {
    return this.list().filter(e => e.trait.core && e.trait.roles?.includes('core')).map(e => e.name);
  }
}

/** 注册表单例（进程内唯一，顺序随首次注册稳定）。 */
export const toolRegistry = new ToolRegistry();

/** 用给定注册表登记内置工具（供 apply 启动时调用；顺序稳定，重复调用不重登记）。 */
export function seedBuiltinTools(registry: ToolRegistry, names: readonly string[]): void {
  for (const name of names) {
    if (!registry.has(name)) registry.ensure(name);
  }
}
