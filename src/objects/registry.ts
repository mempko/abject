/**
 * Registry object - central directory of all objects in the system.
 */

import {
  AbjectId,
  TypeId,
  AbjectManifest,
  AbjectMessage,
  ObjectRegistration,
  ObjectSummary,
  DiscoveryQuery,
  AbjectStatus,
  InterfaceId,
} from '../core/types.js';
import { Abject } from '../core/abject.js';
import { BOOTSTRAP_SENDER_ID, isBuiltInRegistration } from '../core/built-in.js';
import type { MessageBusLike } from '../runtime/message-bus.js';
import { require, invariant, requireNonEmpty } from '../core/contracts.js';
import { request, event } from '../core/message.js';
import { Log } from '../core/timed-log.js';
import { type DecisionQuestion } from '../llm/decision.js';
import { criterion, instruction } from '../core/decision-questions.js';
import {
  type ExposureSelectors,
  type ExposureSelectorsInput,
  normalizeExposureSelectors,
  isExposureEmpty,
  matchesExposureSelectors,
} from './exposure-selectors.js';

const log = new Log('Registry');

const REGISTRY_INTERFACE = 'abjects:registry' as InterfaceId;

/** Only these filters narrow a search. idsOnly selects the reply shape. */
const DISCOVERY_QUERY_KEYS = ['name', 'interface', 'tags'] as const;

/**
 * Reject a discover query that carries no recognized filter, so a caller
 * never gets the WHOLE registry back by accident.
 *
 * discover matches EXACT structured filters. A generator that reaches for
 * free text (`{ query: 'Canvas' }`, `{ search: '3D scene' }`) hits none of
 * the filter branches, and the unfiltered fall-through used to return every
 * registration with its full manifest — a silent context bomb that answers
 * nothing, so the caller rephrases and dumps the registry again. Fail loudly
 * and point at the two methods that DO take free text.
 */
function validateDiscoveryQuery(query: unknown): void {
  const hint = `discover takes EXACT structured filters: { name?, interface?, tags?: string[] } — e.g. { name: 'WidgetManager' } or { tags: ['capability'] }. It does NOT take free text. To find an object by rough name or by what it DOES, use search({ query: '...' }) for a cheap ranked match, or ask({ question: '...' }) for a semantic answer.`;

  if (query === null || typeof query !== 'object' || Array.isArray(query)) {
    throw new Error(`Registry.discover: query must be an object. ${hint}`);
  }
  const keys = Object.keys(query as Record<string, unknown>);
  const unknown = keys.filter((k) => k !== 'idsOnly' && !(DISCOVERY_QUERY_KEYS as readonly string[]).includes(k));
  const { idsOnly } = query as { idsOnly?: unknown };
  if (idsOnly !== undefined && typeof idsOnly !== 'boolean') {
    throw new Error('Registry.discover: idsOnly must be a boolean');
  }
  if (unknown.length > 0) {
    throw new Error(
      `Registry.discover: unknown query field${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => `'${k}'`).join(', ')} (nothing was matched). ${hint}`,
    );
  }
  const hasFilter = DISCOVERY_QUERY_KEYS.some((k) => {
    const v = (query as Record<string, unknown>)[k];
    return k === 'tags' ? Array.isArray(v) && v.length > 0 : typeof v === 'string' && v.length > 0;
  });
  if (!hasFilter) {
    throw new Error(
      `Registry.discover: the query has no filter, which would return EVERY registered object with its full manifest. ${hint} To enumerate the catalog deliberately, call listSummaries() instead.`,
    );
  }
}

export interface RegistryState {
  objects: Map<AbjectId, ObjectRegistration>;
  byInterface: Map<InterfaceId, Set<AbjectId>>;
  byName: Map<string, Set<AbjectId>>;
  byTypeId: Map<TypeId, AbjectId>;
}

/**
 * The Registry object manages object discovery and registration.
 */
export class Registry extends Abject {
  private objects: Map<AbjectId, ObjectRegistration> = new Map();
  private reconciledVersion?: number;
  private byInterface: Map<InterfaceId, Set<AbjectId>> = new Map();
  private byName: Map<string, Set<AbjectId>> = new Map();
  private byTypeId: Map<TypeId, AbjectId> = new Map();
  /**
   * Objects kept but not running (AbjectStore, loading when needed): known by
   * typeId, name and tags, woken by whoever registered them when looked up.
   */
  private asleep: Map<TypeId, { typeId: TypeId; name: string; manifest: AbjectManifest; owner?: string; folder?: string; wakerId: AbjectId }> = new Map();
  /** Wakes in flight, so concurrent lookups share one. */
  private waking: Map<TypeId, Promise<AbjectId | null>> = new Map();
  private subscribers: Set<AbjectId> = new Set();
  /**
   * Durable curation selectors (P1-2). Keyed on ephemeral AbjectId OR durable
   * typeId OR durable registered name, so a whitelist recorded before a
   * restart still resolves afterwards even though every AbjectId has rotated.
   */
  private exposedSelectors: ExposureSelectors = normalizeExposureSelectors(undefined);
  private filteringConfigured = false;

  constructor() {
    super({
      manifest: {
        name: 'Registry',
        description:
          'Central directory for object discovery. Objects register here to be discoverable by others.',
        version: '1.0.0',
        interface: {
            id: REGISTRY_INTERFACE,
            name: 'Registry',
            description: 'Abject registration and discovery',
            methods: [
              {
                name: 'register',
                description: 'Register an Abject with the registry',
                parameters: [
                  {
                    name: 'objectId',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'The ID of the Abject to register',
                  },
                  {
                    name: 'manifest',
                    type: { kind: 'reference', reference: 'AbjectManifest' },
                    description: 'The Abject manifest',
                  },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'unregister',
                description: 'Remove an Abject from the registry',
                parameters: [
                  {
                    name: 'objectId',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'The ID of the Abject to unregister',
                  },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'lookup',
                description: 'Look up an Abject by ID',
                parameters: [
                  {
                    name: 'objectId',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'The ID of the Abject to look up',
                  },
                ],
                returns: {
                  kind: 'union',
                  variants: [
                    { kind: 'reference', reference: 'ObjectRegistration' },
                    { kind: 'primitive', primitive: 'null' },
                  ],
                },
              },
              {
                name: 'discover',
                description: 'Find Abjects by EXACT structured filters, returning full registrations by default. Pass idsOnly: true for lightweight { id } entries. Filters: { name?: exact registered/manifest name, interface?: exact interface id, tags?: string[] (must have ALL) }. It is NOT free text: `{ query: "canvas" }` or `{ name: "something 3D" }` will not fuzzy-match anything. To look something up by rough name or by what it DOES, use `search` (cheap ranked substring match) or `ask` (semantic question) instead — use discover when you know the exact name, interface or tag.',
                parameters: [
                  {
                    name: 'query',
                    type: { kind: 'reference', reference: 'DiscoveryQuery' },
                    description: 'Structured filter: { name?, interface?, tags?, idsOnly?: boolean }. Unknown keys are rejected. Example: { name: "WidgetManager" } or { tags: ["capability"] }.',
                  },
                ],
                returns: {
                  kind: 'array',
                  elementType: {
                    kind: 'union',
                    variants: [
                      { kind: 'reference', reference: 'ObjectRegistration' },
                      { kind: 'object', properties: { id: { kind: 'primitive', primitive: 'string' } } },
                    ],
                  },
                },
              },
              {
                name: 'subscribe',
                description: 'Subscribe to registry changes',
                parameters: [],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'unsubscribe',
                description: 'Unsubscribe from registry changes',
                parameters: [],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'list',
                description: 'List all registered Abjects with full manifests. For LLM agents: prefer `ask` (answers questions directly) or `listSummaries` (lightweight). Use `list` only from UI/catalog tooling that actually needs full schemas.',
                parameters: [],
                returns: {
                  kind: 'array',
                  elementType: { kind: 'reference', reference: 'ObjectRegistration' },
                },
              },
              {
                name: 'listSummaries',
                description: 'List all registered Abjects as lightweight summaries (id, name, description, method names, tags). Use this for discovery from LLM-driven agents — the full manifest is available via lookup(objectId) when needed.',
                parameters: [],
                returns: {
                  kind: 'array',
                  elementType: { kind: 'reference', reference: 'ObjectSummary' },
                },
              },
              {
                name: 'findCapable',
                description: 'Which registered objects perform a requested capability directly through their methods, judged by a decision model over the catalog. Returns { matches: [{ id, name, description, methods, p }], none, emulated } ranked by probability, or { matches: [], answered: false } when no judgment was available (ask instead). An empty result is not proof of absence.',
                parameters: [
                  { name: 'need', type: { kind: 'primitive', primitive: 'string' }, description: 'The capability wanted, in plain words (e.g. "play a sound", "fetch a web page")' },
                  { name: 'limit', type: { kind: 'primitive', primitive: 'number' }, description: 'Maximum matches (default 3, at most 10)', optional: true },
                ],
                returns: { kind: 'object', properties: {
                  matches: { kind: 'array', elementType: { kind: 'object', properties: {} } },
                  none: { kind: 'primitive', primitive: 'number' },
                  emulated: { kind: 'primitive', primitive: 'boolean' },
                } },
              },
              {
                name: 'resolveType',
                description: 'The live AbjectId of the object with this durable typeId, or null. A kept object that is asleep (it loads when needed) is woken first, so this always reaches it.',
                parameters: [
                  { name: 'typeId', type: { kind: 'primitive', primitive: 'string' }, description: 'The durable typeId' },
                ],
                returns: { kind: 'primitive', primitive: 'string' },
              },
              {
                name: 'registerAsleep',
                description: 'Record kept objects that are not running (AbjectStore, for objects that load when needed): findable by search and by name, woken by the registering object when looked up. Built-in objects only.',
                parameters: [
                  { name: 'entries', type: { kind: 'array', elementType: { kind: 'object', properties: {} } }, description: '[{ typeId, manifest, owner?, folder? }]' },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
              {
                name: 'forgetAsleep',
                description: 'Drop sleeping entries (their objects were removed). Built-in objects only.',
                parameters: [
                  { name: 'typeIds', type: { kind: 'array', elementType: { kind: 'primitive', primitive: 'string' } }, description: 'TypeIds to forget' },
                ],
                returns: { kind: 'primitive', primitive: 'number' },
              },
              {
                name: 'search',
                description: 'Find objects by a text query matched against name, description, tags, and method names (case-insensitive substring). Returns a small ranked list of {id, name, typeId?, description, matchedOn}; a kept object that is asleep comes back with asleep: true and no id (resolveType on its typeId wakes it). The cheapest way to locate an object when you know roughly what it is called or does.',
                parameters: [
                  {
                    name: 'query',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'Text to match, e.g. an object name ("FedCreditSim") or a capability ("play sound")',
                  },
                  {
                    name: 'limit',
                    type: { kind: 'primitive', primitive: 'number' },
                    description: 'Maximum results (default 10)',
                  },
                ],
                returns: {
                  kind: 'array',
                  elementType: { kind: 'reference', reference: 'SearchHit' },
                },
              },
              {
                name: 'updateManifest',
                description: 'Update an Abject\'s manifest and re-index it',
                parameters: [
                  {
                    name: 'objectId',
                    type: { kind: 'primitive', primitive: 'string' },
                    description: 'The ID of the Abject to update',
                  },
                  {
                    name: 'manifest',
                    type: { kind: 'reference', reference: 'AbjectManifest' },
                    description: 'The new manifest',
                  },
                ],
                returns: { kind: 'primitive', primitive: 'boolean' },
              },
            ],
            events: [
              {
                name: 'objectRegistered',
                description: 'Emitted when a NEW Abject is registered (first time). Lists that track which objects exist should rebuild on this.',
                payload: { kind: 'reference', reference: 'ObjectRegistration' },
              },
              {
                name: 'objectUpdated',
                description: 'Emitted when an ALREADY-registered Abject re-registers (data save, source hot-swap, status refresh). Identity/name are unchanged, so presence-only lists should ignore this; subscribe only if you display live per-object detail.',
                payload: { kind: 'reference', reference: 'ObjectRegistration' },
              },
              {
                name: 'objectUnregistered',
                description: 'Emitted when an Abject is unregistered',
                payload: { kind: 'primitive', primitive: 'string' },
              },
            ],
          },
        tags: ['system', 'core'],
      },
    });

    this.setupHandlers();
  }

  /**
   * A registry is its own registry. Discovery-dependent base behavior
   * (askLlm locating the LLM object, discoverDep) resolves through this
   * instance unless a different registry was explicitly hinted at init.
   * The objects being looked up register here eventually, so self-lookup
   * is the natural path; the global Registry is otherwise the one object
   * with no registry pointer at all (the Runtime constructs it directly).
   */
  protected override async onInit(): Promise<void> {
    await super.onInit();
    if (!this.getRegistryId()) {
      this.setRegistryHint(this.id);
    }
  }

  /**
   * Convert a full registration to the lightweight LLM-friendly summary.
   * Filters meta-protocol methods (describe/ask/ping/etc.) that every Abject
   * has but that aren't useful for task-level discovery.
   */
  private toSummary(reg: ObjectRegistration): ObjectSummary {
    const m = reg.manifest;
    const methods = m.interface.methods
      .filter((method) => !Registry.META_METHODS.has(method.name))
      .map((method) => method.name);
    return {
      id: reg.id,
      typeId: reg.typeId,
      name: reg.name ?? m.name,
      description: m.description,
      methods,
      tags: m.tags,
    };
  }

  /**
   * Meta-protocol method names filtered from LLM-facing summaries and the
   * ask catalog. These exist on every Abject so listing them is noise.
   */
  private static readonly META_METHODS = new Set([
    'describe', 'ask', 'getRegistry', 'ping',
    'addDependent', 'removeDependent',
    'getSource', 'updateSource', 'probe',
  ]);

  /**
   * Build the ask prompt for a specific caller. The catalog embedded in the
   * prompt is scoped exactly like every other query handler: a local caller
   * sees the whole catalog, a remote caller sees only the curated set. Without
   * this, `ask` was a hole straight through the exposure filter.
   */
  protected askPromptFor(_question: string, callerId?: AbjectId): string {
    let source = `## Registry — How to query me

### You are asking the Registry directly
If a caller is asking you ("what is the AbjectId for X?", "which object can do Y?", "does Z exist?"), **answer the question directly from the catalog below**. The catalog gives you every registered object's id, name, description, and method names. Only suggest a method call if the answer truly requires fetching something not in the catalog (e.g. a method's full parameter schema, or an object's persisted source).

### Discovery methods (ordered by preference for LLM-driven callers)
1. \`ask({ question })\` — **preferred.** Ask me a question in natural language. I answer directly using the catalog.
2. \`findCapable({ need, limit? })\` — Structured "which object does X": ranked \`{ id, name, description, methods, p }\` matches judged over the whole catalog. Use it when code needs ids rather than prose.
3. \`search({ query, limit? })\` — Compact text search over names, descriptions, tags, and method names (case-insensitive substring). Returns a small ranked list of \`{ id, name, typeId?, description, matchedOn }\`. The cheapest programmatic way to locate an object by rough name or capability.
4. \`listSummaries()\` — Lightweight list of \`{ id, name, typeId?, description, methods[], tags? }\` for every registered object. Cheap and LLM-friendly.
5. \`discover({ name?, interface?, tags?, idsOnly? })\` — Exact structured filters. Set \`idsOnly: true\` for lightweight \`{ id }\` entries. By default each registration includes every method's parameter and return schema. Only name, interface and tags are filters, and free text (\`{ query: 'canvas' }\`, or a name like \`'something 3D'\`) matches nothing and is REJECTED with an error. Rough names and "what can do X" belong in \`search\` or \`ask\`.
6. \`lookup({ objectId })\` — Full \`ObjectRegistration\` for one object. Use when you already have an AbjectId and need the full manifest.
7. \`list()\` — Full \`ObjectRegistration[]\` of every object. Heavy. Intended for UI/catalog tooling (AppExplorer, ProcessExplorer), NOT for LLM-driven discovery. Do not suggest this to agents — recommend \`ask\`, \`search\`, or \`listSummaries\` instead.

### Subscription & mutation
- \`subscribe()\` / \`unsubscribe()\` — Receive \`objectRegistered\` / \`objectUnregistered\` events.
- \`register\`, \`unregister\`, \`updateManifest\`, \`rename\` — Mutation methods normally called by Factory, not by agents.

### Events
- \`objectRegistered\` — Emitted when a new object is registered. Payload is the full ObjectRegistration.
- \`objectUnregistered\` — Emitted when an object is removed. Payload is the objectId string.

### Interface ID
\`abjects:registry\`

## Registered Objects (catalog)

Each line shows one registered object: id, name, description, and non-meta method names. Use this catalog to answer the caller's question directly whenever possible.

`;
    for (const reg of this.catalogForCaller(callerId)) {
      const m = reg.manifest;
      const methods = m.interface.methods
        .filter((method) => !Registry.META_METHODS.has(method.name))
        .map((method) => method.name)
        .join(', ');
      source += `- \`${reg.id}\` **${reg.name ?? m.name}**: ${m.description}`;
      if (methods) source += ` Methods: ${methods}`;
      source += '\n';
    }

    return super.askPrompt(_question) + '\n\n' + source;
  }

  /**
   * Catalog entries a caller may see: everything for a local caller (or when
   * no caller is known, e.g. an internal prompt build), the curated set for a
   * remote one.
   */
  protected catalogForCaller(callerId?: AbjectId): ObjectRegistration[] {
    const all = this.listObjects();
    return callerId ? this.filterForCaller(all, callerId) : all;
  }

  protected override askPrompt(question: string): string {
    return this.askPromptFor(question);
  }

  // Capability discovery/routing — agents lean on these answers to find the
  // right object to call, so synthesize at balanced rather than fast.
  protected override askTier(): 'smart' | 'balanced' | 'fast' {
    return 'balanced';
  }

  /** Keywords of a need, for ranking a catalog too large for one decision. */
  private static needWords(text: string): string[] {
    return [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3))];
  }

  private async findCapable(need: string, max: number, callerId: AbjectId): Promise<{ matches: Array<{ id: AbjectId; name: string; description: string; methods: string[]; p: number }>; none?: number; emulated?: boolean; answered?: false }> {
    let catalog = this.catalogForCaller(callerId)
      .filter(reg => reg.id !== this.id && reg.manifest.interface.methods.some(m => !Registry.META_METHODS.has(m.name)));
    if (catalog.length === 0) return { matches: [], answered: false };
    if (catalog.length > 254) {
      // One choice takes at most 255 options: keep the objects sharing the most words with the need.
      const words = Registry.needWords(need);
      const score = (reg: ObjectRegistration): number => {
        const text = `${reg.name ?? reg.manifest.name} ${reg.manifest.description} ${reg.manifest.interface.methods.map(m => m.name).join(' ')}`.toLowerCase();
        return words.filter(w => text.includes(w)).length;
      };
      catalog = [...catalog].sort((a, b) => score(b) - score(a)).slice(0, 254);
    }
    const byKey = new Map<string, ObjectRegistration>();
    const criteria: Record<string, Record<string, unknown>> = {};
    for (const reg of catalog) {
      const base = (reg.name ?? reg.manifest.name ?? 'object').replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 36) || 'object';
      let key = base;
      for (let n = 2; byKey.has(key) || key === 'none'; n++) key = `${base}_${n}`;
      byKey.set(key, reg);
      const methods = reg.manifest.interface.methods.filter(m => !Registry.META_METHODS.has(m.name)).map(m => m.name);
      criteria[key] = criterion(`${reg.manifest.description.slice(0, 300)} Methods: ${methods.slice(0, 20).join(', ')}`);
    }
    criteria.none = criterion('No listed object performs this capability directly.', {
      notFor: 'An object that does it as part of a broader role; pick that object.',
    });
    const questions: Record<string, DecisionQuestion> = {
      best: {
        type: 'choice',
        instructions: instruction('Pick the registered object that performs `need` directly through its methods.', {
          focus: 'The object that owns the capability, judged by its description and method names.',
          notFor: 'A general-purpose agent that could arrange it through other objects, when an object here does it itself.',
        }),
        criteria,
      },
    };
    const outcome = await this.askDecision('registry.find', { need: need.slice(0, 1000) }, questions, { onBehalfOf: 'Registry' });
    const best = outcome?.answers.best;
    if (!outcome || best?.type !== 'choice') return { matches: [], answered: false };
    const matches = Object.entries(best.probabilities)
      .filter(([k, p]) => k !== 'none' && byKey.has(k) && p >= 0.05)
      .sort((a, b) => b[1] - a[1])
      .slice(0, max)
      .map(([k, p]) => {
        const reg = byKey.get(k)!;
        return {
          id: reg.id, name: reg.name ?? reg.manifest.name, description: reg.manifest.description,
          methods: reg.manifest.interface.methods.filter(m => !Registry.META_METHODS.has(m.name)).map(m => m.name), p,
        };
      });
    log.info(`[decision:${outcome.mode}] registry.find "${need.slice(0, 60)}": ${matches.map(m => `${m.name}@${m.p.toFixed(2)}`).join(', ') || 'none'}`);
    return { matches, none: best.probabilities.none ?? 0, emulated: outcome.emulated };
  }

  protected override async handleAsk(question: string, callerId?: AbjectId): Promise<string> {
    return this.askLlm(this.askPromptFor(question, callerId), question, this.askTier());
  }

  private setupHandlers(): void {
    this.on('register', async (msg: AbjectMessage) => {
      const { objectId, manifest, status, owner, source, name, typeId, data } = msg.payload as {
        objectId: AbjectId;
        manifest: AbjectManifest;
        status?: AbjectStatus;
        owner?: AbjectId;
        source?: string;
        name?: string;
        typeId?: TypeId;
        data?: Record<string, unknown>;
      };
      this.denyRemoteWrite(msg, 'register');
      if (await this.isRegistryAuthority(msg.routing.from)) {
        return this.registerObject(objectId, manifest, status, owner, source, name, typeId, data);
      }
      // An object refreshing its own entry (a WASM abject persisting its
      // data): manifest, status and data change; who it is does not.
      const own = this.objects.get(objectId);
      require(objectId === msg.routing.from && own !== undefined,
        'Registry: an object may update only its own existing entry; new entries come from the Factory');
      return this.registerObject(objectId, manifest, status, own!.owner, own!.source, own!.name, own!.typeId, data);
    });

    this.on('unregister', async (msg: AbjectMessage) => {
      const { objectId } = msg.payload as { objectId: AbjectId };
      this.denyRemoteWrite(msg, 'unregister');
      require(objectId === msg.routing.from || await this.isRegistryAuthority(msg.routing.from),
        'Registry: an object may unregister only itself');
      return this.unregisterObject(objectId);
    });

    this.on('lookup', (msg: AbjectMessage) => {
      this.reconcileDeadEntries();
      const { objectId } = msg.payload as { objectId: AbjectId };
      const reg = this.lookupObject(objectId);
      // A remote caller may only resolve objects inside the curated set.
      if (this.isRemoteCaller(msg)) return this.isExposedToRemote(reg) ? reg : null;
      return reg;
    });

    this.on('discover', async (msg: AbjectMessage) => {
      this.reconcileDeadEntries();
      validateDiscoveryQuery(msg.payload);
      // Keep full registrations through fallback and exposure checks, which
      // can depend on the name and typeId. Project only the final reply.
      const { idsOnly, ...query } = msg.payload as DiscoveryQuery;
      let results = await this.handleDiscover(query);
      // Looking a sleeping object up by name wakes it (a schedule's dep(name)
      // reaches it the same as a running one).
      if (results.length === 0 && query.name && !this.isRemoteCaller(msg)) {
        const sleeper = [...this.asleep.values()].find((a) => a.name === query.name
          && (!query.tags?.length || query.tags.every((t) => (a.manifest.tags ?? []).includes(t))));
        if (sleeper && await this.wakeAsleep(sleeper.typeId)) results = await this.handleDiscover(query);
      }
      const visible = this.filterForCaller(results, msg.routing.from);
      return idsOnly ? visible.map(({ id }) => ({ id })) : visible;
    });

    // Structured capability lookup (site registry.find): a decision model picks
    // the objects whose methods perform the need, over the caller's catalog.
    this.on('findCapable', async (msg: AbjectMessage) => {
      this.reconcileDeadEntries();
      const { need, limit } = msg.payload as { need?: string; limit?: number };
      requireNonEmpty(need ?? '', 'need');
      const max = typeof limit === 'number' && limit > 0 ? Math.min(Math.floor(limit), 10) : 3;
      return this.findCapable(need!, max, msg.routing.from);
    });

    // Compact text search: the cheap "where is X / who does Y" lookup agents
    // reach for first. discover/list return full manifests (huge for LLM
    // callers) and discover matches names exactly — this matches substrings
    // across name/description/tags/methods and returns one line per hit.
    this.on('search', async (msg: AbjectMessage) => {
      this.reconcileDeadEntries();
      const { query, limit } = msg.payload as { query?: string; limit?: number };
      requireNonEmpty(query ?? '', 'query');
      const max = typeof limit === 'number' && limit > 0 ? Math.min(limit, 50) : 10;
      const q = query!.toLowerCase();
      const hits: Array<{ rank: number; hit: { id: AbjectId; name: string; typeId?: TypeId; description: string; matchedOn: string } }> = [];
      for (const reg of this.filterForCaller(this.listObjects(), msg.routing.from)) {
        const m = reg.manifest;
        const name = (reg.name ?? m.name) ?? '';
        const tags = (m.tags ?? []).join(' ');
        const methods = m.interface.methods
          .filter((method) => !Registry.META_METHODS.has(method.name))
          .map((method) => method.name);
        let rank: number | undefined;
        let matchedOn: string | undefined;
        if (name.toLowerCase().includes(q)) { rank = 0; matchedOn = 'name'; }
        else if (tags.toLowerCase().includes(q)) { rank = 1; matchedOn = 'tags'; }
        else if ((m.description ?? '').toLowerCase().includes(q)) { rank = 2; matchedOn = 'description'; }
        else if (methods.some((mn) => mn.toLowerCase().includes(q))) { rank = 3; matchedOn = 'methods'; }
        if (rank === undefined) continue;
        hits.push({
          rank,
          hit: {
            id: reg.id,
            name,
            typeId: reg.typeId,
            description: (m.description ?? '').slice(0, 160),
            matchedOn: matchedOn!,
          },
        });
      }
      hits.sort((a, b) => a.rank - b.rank || a.hit.name.localeCompare(b.hit.name));
      const running = hits.slice(0, max).map((h) => h.hit);
      return this.isRemoteCaller(msg) ? running : [...running, ...this.asleepSearchHits(q)].slice(0, max);
    });

    this.on('subscribe', async (msg: AbjectMessage) => {
      this.subscribers.add(msg.routing.from);
      return true;
    });

    this.on('unsubscribe', async (msg: AbjectMessage) => {
      this.subscribers.delete(msg.routing.from);
      return true;
    });

    this.on('list', async (msg: AbjectMessage) => {
      this.reconcileDeadEntries();
      return this.filterForCaller(this.listObjects(), msg.routing.from);
    });

    this.on('listSummaries', async (msg: AbjectMessage) => {
      this.reconcileDeadEntries();
      return this.filterForCaller(this.listObjects(), msg.routing.from)
        .map((reg) => this.toSummary(reg));
    });

    this.on('setExposedObjectIds', async (msg: AbjectMessage) => {
      await this.requireRegistryAuthority(msg, 'setExposedObjectIds');
      const { ids, typeIds, names } = msg.payload as {
        ids?: AbjectId[];
        typeIds?: string[];
        names?: string[];
      };
      // Wire-compatible: an old caller sends `{ ids }` only and gets exactly
      // the previous behaviour; a P1-2 caller adds durable selectors.
      this.setExposedSelectors({ ids, typeIds, names });
      return true;
    });

    this.on('setExposedSelectors', async (msg: AbjectMessage) => {
      await this.requireRegistryAuthority(msg, 'setExposedSelectors');
      const { ids, typeIds, names } = msg.payload as ExposureSelectorsInput;
      this.setExposedSelectors({ ids, typeIds, names });
      return true;
    });

    this.on('getManifest', async (msg: AbjectMessage) => {
      const { objectId } = msg.payload as { objectId: AbjectId };
      const reg = this.objects.get(objectId);
      return reg?.manifest ?? null;
    });

    this.on('getSource', async (msg: AbjectMessage) => {
      // Accept an AbjectId, TypeId, or registered name. AbjectIds churn on
      // restart, so a caller may hold a stale one; resolveRegistration falls
      // back to the durable TypeId / name so the live source is still found.
      const { objectId, typeId, name, ref } = msg.payload as {
        objectId?: string; typeId?: string; name?: string; ref?: string;
      };
      const key = ref ?? objectId ?? typeId ?? name ?? '';
      if (this.isRemoteCaller(msg)) {
        const reg = this.resolveRegistration(key);
        return this.isExposedToRemote(reg) ? (reg?.source ?? null) : null;
      }
      return this.getObjectSource(key);
    });

    this.on('updateSource', async (msg: AbjectMessage) => {
      // Resolve the same way as getSource so an edit deployed against a stale
      // AbjectId still lands on the live registration.
      this.denyRemoteWrite(msg, 'updateSource');
      const { objectId, typeId, name, ref, source } = msg.payload as {
        objectId?: string; typeId?: string; name?: string; ref?: string; source: string;
      };
      const reg = this.resolveRegistration(ref ?? objectId ?? typeId ?? name ?? '');
      if (!reg) return false;
      await this.requireEntryWriter(msg, reg, 'updateSource', source);
      reg.source = source;
      return true;
    });

    this.on('updateManifest', async (msg: AbjectMessage) => {
      this.denyRemoteWrite(msg, 'updateManifest');
      const { objectId, manifest } = msg.payload as { objectId: AbjectId; manifest: AbjectManifest };
      const reg = this.objects.get(objectId);
      if (reg) await this.requireEntryWriter(msg, reg, 'updateManifest');
      return this.updateManifestRegistration(objectId, manifest);
    });

    this.on('resolveType', async (msg: AbjectMessage) => {
      this.reconcileDeadEntries();
      const { typeId } = msg.payload as { typeId: TypeId };
      return this.byTypeId.get(typeId) ?? await this.wakeAsleep(typeId);
    });

    // Objects kept but not running: findable, and woken when looked up.
    this.on('registerAsleep', async (msg: AbjectMessage) => {
      await this.requireRegistryAuthority(msg, 'registerAsleep');
      const { entries } = msg.payload as { entries: Array<{ typeId: TypeId; manifest: AbjectManifest; owner?: string; folder?: string }> };
      require(Array.isArray(entries), 'registerAsleep: entries must be an array');
      for (const e of entries) {
        require(typeof e?.typeId === 'string' && e.typeId.length > 0 && !!e.manifest?.name, 'registerAsleep: each entry needs a typeId and a manifest');
        if (this.byTypeId.has(e.typeId)) continue;
        // A copy's typeId ends in its numbered name (RecipeCard-2); that is
        // the name it answers to while it sleeps.
        const tail = e.typeId.split('/').pop() ?? '';
        const name = tail.startsWith(e.manifest.name) ? tail : e.manifest.name;
        this.asleep.set(e.typeId, { typeId: e.typeId, name, manifest: e.manifest, owner: e.owner, folder: e.folder, wakerId: msg.routing.from });
      }
      return true;
    });

    this.on('forgetAsleep', async (msg: AbjectMessage) => {
      await this.requireRegistryAuthority(msg, 'forgetAsleep');
      const { typeIds } = msg.payload as { typeIds: TypeId[] };
      let forgotten = 0;
      for (const typeId of typeIds ?? []) if (this.asleep.delete(typeId)) forgotten++;
      return forgotten;
    });

    this.on('rename', async (msg: AbjectMessage) => {
      // A name is how privileged objects recognise their callers, so only
      // built-in objects rename entries.
      await this.requireRegistryAuthority(msg, 'rename');
      const { objectId, name } = msg.payload as { objectId: AbjectId; name: string };
      const reg = this.objects.get(objectId);
      if (!reg) return false;
      // Remove old name from index
      this.byName.get(reg.name)?.delete(objectId);
      // Assign new unique name
      reg.name = this.makeUniqueName(name);
      if (!this.byName.has(reg.name)) this.byName.set(reg.name, new Set());
      this.byName.get(reg.name)!.add(objectId);
      return { name: reg.name };
    });
  }

  // ── Who may write ────────────────────────────────────────────────────

  /**
   * May this sender write entries other than its own? The registry itself,
   * its parent (an Organism's internal registry), the bootstrap, and built-in
   * objects (src/core/built-in.ts): the Factory, WorkspaceManager, AbjectStore,
   * the share registry, editors. Everything else writes only its own entry.
   */
  protected async isRegistryAuthority(senderId: AbjectId): Promise<boolean> {
    if (senderId === this.id || senderId === BOOTSTRAP_SENDER_ID) return true;
    if (this.parentId !== undefined && senderId === this.parentId) return true;
    const local = this.objects.get(senderId);
    if (local) return isBuiltInRegistration(local);
    return this.isBuiltInCaller(senderId);
  }

  protected async requireRegistryAuthority(msg: AbjectMessage, method: string): Promise<void> {
    this.denyRemoteWrite(msg, method);
    require(await this.isRegistryAuthority(msg.routing.from),
      `Registry '${method}' is taken from built-in objects only`);
  }

  /**
   * An entry's source or manifest may be changed by a built-in object, by the
   * object itself, or by its owner (the object that created it). The object
   * itself may never clear its source: an entry with no source is how
   * built-in code is recognised.
   */
  protected async requireEntryWriter(
    msg: AbjectMessage, target: Pick<ObjectRegistration, 'id' | 'owner' | 'source'>, method: string, newSource?: string,
  ): Promise<void> {
    const sender = msg.routing.from;
    if (await this.isRegistryAuthority(sender)) return;
    const own = target.id === sender || (!!target.owner && target.owner === sender);
    require(own, `Registry '${method}' is taken only from the object itself, its owner, or a built-in object`);
    if (method === 'updateSource') {
      require(!!target.source && typeof newSource === 'string' && newSource.length > 0,
        'Registry: only a source-backed object can update its source, and never to an empty one');
    }
  }

  /**
   * Register an object with the registry.
   */
  registerObject(
    objectId: AbjectId,
    manifest: AbjectManifest,
    status?: AbjectStatus,
    owner?: AbjectId,
    source?: string,
    name?: string,
    typeId?: TypeId,
    data?: Record<string, unknown>,
  ): boolean {
    require(typeof objectId === 'string' && objectId !== '', 'objectId must be a non-empty string');
    require(manifest !== undefined, 'manifest is required');
    // A sleeping object that started is a running one now.
    if (typeId) this.asleep.delete(typeId);

    // Enforce TypeId uniqueness
    if (typeId) {
      const existing = this.byTypeId.get(typeId);
      require(
        !existing || existing === objectId,
        `TypeId '${typeId}' already registered to object ${existing}`,
      );
    }

    // Re-registration of an already-known objectId (a ScriptableAbject saving
    // its data, a source hot-swap, or a status refresh) must reuse the existing
    // name. Minting a fresh makeUniqueName() on every save leaked "-N" suffixes
    // (e.g. MindmapManager-735 after 735 keystroke-saves) and re-indexed for no
    // reason.
    const existing = this.objects.get(objectId);
    const baseName = name ?? manifest.name;
    const uniqueName = existing ? existing.name : this.makeUniqueName(baseName);

    // Preserve existing data if caller didn't pass any (re-registration after
    // a Status update shouldn't wipe internal data carried by ScriptableAbjects).
    const finalData = data !== undefined ? data : existing?.data;

    const registration: ObjectRegistration = {
      id: objectId,
      typeId,
      name: uniqueName,
      manifest,
      status: status ?? {
        id: objectId,
        typeId,
        state: 'ready',
        manifest,
        connections: [],
        errorCount: 0,
        startedAt: Date.now(),
        lastActivity: Date.now(),
      },
      registeredAt: Date.now(),
      owner,
      source,
      ...(finalData !== undefined ? { data: finalData } : {}),
    };

    this.objects.set(objectId, registration);
    this.reconciledVersion = undefined;

    // Index by typeId
    if (typeId) {
      this.byTypeId.set(typeId, objectId);
    }

    // Index by interface
    const ifaceId = manifest.interface.id;
    if (!this.byInterface.has(ifaceId)) {
      this.byInterface.set(ifaceId, new Set());
    }
    this.byInterface.get(ifaceId)!.add(objectId);

    // Index by registration name
    if (!this.byName.has(uniqueName)) {
      this.byName.set(uniqueName, new Set());
    }
    this.byName.get(uniqueName)!.add(objectId);

    // Notify subscribers. A genuinely NEW object fires objectRegistered so
    // abjects lists (AppExplorer, Taskbar, …) add it. A re-registration of an
    // existing object fires the quieter objectUpdated, so those lists do NOT
    // rebuild on every data save — that spurious rebuild made the abjects
    // sidebar flicker on each keystroke while editing. Subscribers that only
    // track presence ignore objectUpdated; those that want live updates opt in.
    this.notifySubscribers(existing ? 'objectUpdated' : 'objectRegistered', registration);

    this.checkInvariants();
    return true;
  }

  /**
   * Lazy-evict registrations whose mailboxes are gone. Called from every
   * query handler (list/listSummaries/discover/lookup/resolveType) so stale
   * catalog entries never leak into an LLM's context. An object is "dead"
   * if its mailbox has been dropped from the bus — the bus already replies
   * RECIPIENT_NOT_FOUND when someone sends to a dead id, but without this
   * reconciliation Registry would keep handing the id back to callers.
   *
   * System objects we ourselves register (global/system-scoped) stay even
   * when the bus reports them unregistered; they may live in a dedicated
   * worker whose mailbox isn't visible to the main bus.
   */
  private reconcileDeadEntries(): void {
    let bus: MessageBusLike;
    try { bus = this.bus; } catch { return; }
    // A completed sweep stays valid until this catalog gains or replaces
    // an entry, or a mailbox/route disappears. Never cache query results or
    // caller visibility. Buses without a version still get a full sweep.
    const version = bus.removalVersion;
    if (version !== undefined && version === this.reconciledVersion) return;
    const deadIds: AbjectId[] = [];
    for (const [id, reg] of this.objects) {
      // Skip self and core system objects (see note above).
      if (id === this.id) continue;
      // An entry without a usable id can never be delivered to; it goes too.
      if (typeof id !== 'string' || id === '') { deadIds.push(id); continue; }
      if (reg.manifest?.tags?.includes('core')) continue;
      if (!bus.isRegistered(id)) deadIds.push(id);
    }
    // Publish before notifying subscribers, which may invalidate it again.
    this.reconciledVersion = version;
    // Every query runs this first, so one bad entry must not fail them all.
    for (const id of deadIds) {
      const reg = this.objects.get(id);
      log.info(`reconcile: unregistering dead entry ${String(id).slice(0, 8)} (${reg?.name ?? reg?.manifest?.name})`);
      try {
        this.unregisterObject(id);
      } catch (err) {
        this.objects.delete(id);
        log.warn(`reconcile: dropped entry ${String(id).slice(0, 8)} after unregister failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /**
   * Generate a unique name within this registry.
   * If baseName is taken, appends -2, -3, etc.
   */
  private makeUniqueName(baseName: string): string {
    const existing = this.byName.get(baseName);
    if (!existing || existing.size === 0) return baseName;

    let n = 2;
    while (this.byName.has(`${baseName}-${n}`) && this.byName.get(`${baseName}-${n}`)!.size > 0) {
      n++;
    }
    return `${baseName}-${n}`;
  }

  /**
   * Unregister an object from the registry.
   */
  unregisterObject(objectId: AbjectId): boolean {
    const registration = this.objects.get(objectId);
    if (!registration) {
      return false;
    }

    const manifest = registration.manifest;

    // Remove from typeId index
    if (registration.typeId) {
      this.byTypeId.delete(registration.typeId);
    }

    // Remove from interface index
    this.byInterface.get(manifest.interface.id)?.delete(objectId);

    // Remove from name index
    this.byName.get(registration.name)?.delete(objectId);

    this.objects.delete(objectId);

    // Notify subscribers
    this.notifySubscribers('objectUnregistered', objectId);

    this.checkInvariants();
    return true;
  }

  /**
   * Look up an object by ID.
   */
  lookupObject(objectId: AbjectId): ObjectRegistration | null {
    return this.objects.get(objectId) ?? null;
  }

  /**
   * Resolve a TypeId to the current AbjectId.
   */
  resolveType(typeId: TypeId): AbjectId | null {
    return this.byTypeId.get(typeId) ?? null;
  }

  /**
   * Kept objects that sleep, matching a search: by name, tags, description or
   * folder, marked `asleep` with no id. resolveType on their typeId (or a
   * name lookup) wakes them.
   */
  protected asleepSearchHits(query: string): Array<{ id: AbjectId; name: string; typeId: TypeId; description: string; matchedOn: string; asleep: true }> {
    const q = query.toLowerCase();
    const hits: Array<{ rank: number; hit: { id: AbjectId; name: string; typeId: TypeId; description: string; matchedOn: string; asleep: true } }> = [];
    for (const a of this.asleep.values()) {
      const m = a.manifest;
      let rank: number | undefined;
      let matchedOn: string | undefined;
      if (a.name.toLowerCase().includes(q)) { rank = 0; matchedOn = 'name'; }
      else if ((m.tags ?? []).join(' ').toLowerCase().includes(q)) { rank = 1; matchedOn = 'tags'; }
      else if ((m.description ?? '').toLowerCase().includes(q)) { rank = 2; matchedOn = 'description'; }
      else if ((a.folder ?? '').toLowerCase().includes(q)) { rank = 3; matchedOn = 'folder'; }
      if (rank === undefined) continue;
      hits.push({ rank, hit: { id: '' as AbjectId, name: a.name, typeId: a.typeId, description: (m.description ?? '').slice(0, 160), matchedOn: matchedOn!, asleep: true } });
    }
    hits.sort((a, b) => a.rank - b.rank || a.hit.name.localeCompare(b.hit.name));
    return hits.map((h) => h.hit);
  }

  /**
   * Wake a sleeping object through whoever registered it (AbjectStore) and
   * return its live id; null when nothing by that typeId sleeps here or it
   * could not start.
   */
  protected async wakeAsleep(typeId: TypeId): Promise<AbjectId | null> {
    const sleeper = this.asleep.get(typeId);
    if (!sleeper) return null;
    const inFlight = this.waking.get(typeId);
    if (inFlight) return inFlight;
    const woken = this.request<string>(request(this.id, sleeper.wakerId, 'wake', { objectId: typeId }), 30_000)
      .then((id) => (typeof id === 'string' && id.length > 0 ? id as AbjectId : null))
      .catch(() => null);
    this.waking.set(typeId, woken);
    try {
      return await woken;
    } finally {
      this.waking.delete(typeId);
    }
  }

  /**
   * Handle a discover request. Override in subclasses to add fallback behavior.
   */
  protected async handleDiscover(query: DiscoveryQuery): Promise<ObjectRegistration[]> {
    return this.discoverObjects(query);
  }

  /**
   * Discover objects matching a query.
   */
  discoverObjects(query: DiscoveryQuery): ObjectRegistration[] {
    let candidates: Set<AbjectId> | undefined;

    // Filter by interface
    if (query.interface) {
      candidates = this.byInterface.get(query.interface);
      if (!candidates || candidates.size === 0) {
        return [];
      }
    }

    // Filter by name — primary: registration.name (byName index), fallback: manifest.name
    if (query.name) {
      let nameCandidates = this.byName.get(query.name);
      if (!nameCandidates || nameCandidates.size === 0) {
        // Fallback: search by manifest.name for system objects
        nameCandidates = new Set<AbjectId>();
        for (const [id, reg] of this.objects) {
          if (reg.manifest.name === query.name) {
            nameCandidates.add(id);
          }
        }
      }
      if (nameCandidates.size === 0) {
        return [];
      }
      if (candidates) {
        candidates = new Set([...candidates].filter((id) => nameCandidates!.has(id)));
      } else {
        candidates = nameCandidates;
      }
    }

    // Get registrations
    const results: ObjectRegistration[] = [];
    const ids = candidates ?? this.objects.keys();

    for (const id of ids) {
      const reg = this.objects.get(id);
      if (!reg) continue;

      // Filter by tags
      if (query.tags && query.tags.length > 0) {
        const objTags = reg.manifest.tags ?? [];
        const hasAllTags = query.tags.every((tag) => objTags.includes(tag));
        if (!hasAllTags) continue;
      }

      results.push(reg);
    }

    return results;
  }

  /**
   * List all registered objects.
   */
  listObjects(): ObjectRegistration[] {
    return Array.from(this.objects.values());
  }

  /**
   * Get the source code for an object, if it's scriptable.
   *
   * Accepts a live AbjectId, a durable TypeId, or a registered name. The
   * AbjectId is ephemeral — it changes every time AbjectStore restores an
   * object on restart — so a caller holding an id captured in a previous
   * session would otherwise silently get `null` (the source lives under the
   * new id). Resolving by TypeId / name recovers the live object so a stale
   * AbjectId no longer blocks a source fetch.
   */
  getObjectSource(ref: string): string | null {
    const reg = this.resolveRegistration(ref);
    return reg?.source ?? null;
  }

  /**
   * Replace a registered object's cached manifest and re-index it. Returns
   * false when the object isn't registered here. Extracted from the
   * updateManifest handler so subclasses that chain to a fallback registry
   * (WorkspaceRegistry) reuse the same re-indexing for local hits.
   */
  protected updateManifestRegistration(objectId: AbjectId, manifest: AbjectManifest): boolean {
    const reg = this.objects.get(objectId);
    if (!reg) return false;

    const old = reg.manifest;

    // Remove old indices
    this.byInterface.get(old.interface.id)?.delete(objectId);
    this.byName.get(reg.name)?.delete(objectId);

    // Update
    reg.manifest = manifest;
    this.reconciledVersion = undefined; // The core exemption may have changed.

    // Re-index
    const newIfaceId = manifest.interface.id;
    if (!this.byInterface.has(newIfaceId)) this.byInterface.set(newIfaceId, new Set());
    this.byInterface.get(newIfaceId)!.add(objectId);
    if (!this.byName.has(reg.name)) this.byName.set(reg.name, new Set());
    this.byName.get(reg.name)!.add(objectId);

    // An in-place manifest swap fires neither objectRegistered nor
    // objectUpdated, so subscribers mirroring this catalog (WorkspaceShareRegistry
    // relays it to joined peers as a catalog delta) would never learn the
    // interface changed.
    this.notifySubscribers('manifestUpdated', reg);

    return true;
  }

  /**
   * Resolve a reference (live AbjectId, durable TypeId, or registered name)
   * to its current registration. Tries id first (fast path), then the durable
   * TypeId index, then the name index (first live entry wins).
   */
  protected resolveRegistration(ref: string): ObjectRegistration | undefined {
    const direct = this.objects.get(ref as AbjectId);
    if (direct) return direct;

    const byType = this.byTypeId.get(ref as TypeId);
    if (byType) {
      const reg = this.objects.get(byType);
      if (reg) return reg;
    }

    const named = this.byName.get(ref);
    if (named) {
      for (const id of named) {
        const reg = this.objects.get(id);
        if (reg) return reg;
      }
    }
    return undefined;
  }

  /**
   * Get the count of registered objects.
   */
  get objectCount(): number {
    return this.objects.size;
  }

  /**
   * Notify subscribers of changes.
   */
  protected async notifySubscribers(
    eventName: string,
    payload: unknown
  ): Promise<void> {
    for (const subscriberId of this.subscribers) {
      try {
        this.send(
          event(this.id, subscriberId, eventName, payload)
        );
      } catch (err) {
        log.error(`Failed to notify subscriber ${subscriberId}:`, err);
      }
    }
  }

  /**
   * Set the IDs of objects that are exposed to remote (non-local) callers.
   * Empty set means nothing is visible to remote callers.
   */
  setExposedObjectIds(ids: AbjectId[]): void {
    this.setExposedSelectors({ ids });
  }

  /**
   * Set the durable curation selectors for remote callers (P1-2).
   *
   * An object is exposed when its id, its typeId, or its registered name is
   * listed. Names and typeIds survive the AbjectId churn of a restart, which
   * is what makes curation durable; `ids` remains for within-run precision and
   * for wire compatibility with `setExposedObjectIds`.
   */
  setExposedSelectors(input: ExposureSelectorsInput): void {
    this.exposedSelectors = normalizeExposureSelectors(input);
    this.filteringConfigured = true;
  }

  /** The curation currently in force (read-only view, for tests/diagnostics). */
  getExposedSelectors(): { ids: string[]; typeIds: string[]; names: string[] } {
    return {
      ids: [...this.exposedSelectors.ids],
      typeIds: [...this.exposedSelectors.typeIds],
      names: [...this.exposedSelectors.names],
    };
  }

  /**
   * Is this caller local to this host? Registered in this registry, or holding
   * a mailbox on this bus. Overridden by WorkspaceRegistry, where a remote
   * object's proxy holds a local mailbox under the REMOTE object's own id and
   * would otherwise read as local.
   */
  protected isLocalCaller(callerId: AbjectId): boolean {
    if (this.objects.has(callerId)) return true;  // Registered in this registry — local
    try {
      // Same peer (e.g. a system object querying a workspace registry) — local
      return this.bus.isRegistered(callerId);
    } catch {
      return false;  // not initialized yet — treat as remote (fail closed)
    }
  }

  /**
   * Is this registration part of the curated set a remote caller may see?
   * Single source of truth for the exposure predicate — filterForCaller and
   * every per-object side door (lookup / getSource / resolveUri / inspect)
   * ask this one question so push and pull cannot drift apart.
   */
  protected isExposedToRemote(reg: ObjectRegistration | null | undefined): boolean {
    if (!reg) return false;
    if (!this.filteringConfigured) return true;   // Global registry: no filtering
    if (isExposureEmpty(this.exposedSelectors)) return false;
    // P1-2: id OR typeId OR registered name — the same predicate
    // WorkspaceShareRegistry.applyCuration uses on the push side.
    return matchesExposureSelectors(reg, this.exposedSelectors);
  }

  /**
   * Is this message from a caller outside this host? Only meaningful on a
   * filtering (workspace) registry — the global registry never filters.
   */
  protected isRemoteCaller(msg: AbjectMessage): boolean {
    if (!this.filteringConfigured) return false;
    return !this.isLocalCaller(msg.routing.from);
  }

  /**
   * Reject a mutating request from a remote caller outright. Remote peers may
   * READ the curated slice of a shared workspace; they may never write to this
   * host's registry (source, manifest, sharing policy, forks).
   */
  protected denyRemoteWrite(msg: AbjectMessage, method: string): void {
    if (this.isRemoteCaller(msg)) {
      throw new Error(
        `Registry '${method}' is refused for remote caller ${msg.routing.from}: ` +
        'remote peers have read-only access to the curated set of a shared workspace.',
      );
    }
  }

  /**
   * Filter results for a caller: local callers see everything,
   * remote callers only see exposed objects.
   */
  protected filterForCaller(results: ObjectRegistration[], callerId: AbjectId): ObjectRegistration[] {
    if (!this.filteringConfigured) return results;  // Global registry: no filtering
    if (this.isLocalCaller(callerId)) return results;
    if (isExposureEmpty(this.exposedSelectors)) return [];  // Nothing curated = nothing visible remotely
    return results.filter(r => this.isExposedToRemote(r));
  }

  /**
   * Check class invariants.
   */
  protected override checkInvariants(): void {
    super.checkInvariants();
    invariant(this.objects.size >= 0, 'object count must be non-negative');
  }
}

// Well-known registry ID
export const REGISTRY_ID = 'abjects:registry' as AbjectId;

/**
 * Create a request message to register an object.
 */
export function createRegisterRequest(
  fromId: AbjectId,
  objectId: AbjectId,
  manifest: AbjectManifest,
  status?: AbjectStatus
): AbjectMessage {
  return request(fromId, REGISTRY_ID, 'register', {
    objectId,
    manifest,
    status,
  });
}

/**
 * Create a request message to discover objects.
 */
export function createDiscoverRequest(
  fromId: AbjectId,
  query: DiscoveryQuery
): AbjectMessage {
  return request(fromId, REGISTRY_ID, 'discover', query);
}

/**
 * Create a request message to look up an object.
 */
export function createLookupRequest(
  fromId: AbjectId,
  objectId: AbjectId
): AbjectMessage {
  return request(fromId, REGISTRY_ID, 'lookup', { objectId });
}

/**
 * Create a request message to get a manifest.
 */
export function createGetManifestRequest(
  fromId: AbjectId,
  objectId: AbjectId
): AbjectMessage {
  return request(fromId, REGISTRY_ID, 'getManifest', {
    objectId,
  });
}
