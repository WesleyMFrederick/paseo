import { createWorkspaceRuntimeStore } from "./workspace-runtime-store/index.js";
import { createAgentMessageDeliveryStub } from "./test-utils/session-stubs.js";
import {
  createMessageReceiptsStub,
  createTestCreationService,
} from "./test-utils/session-stubs.js";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type pino from "pino";
import { buildServiceTunnelExposureId } from "./tunnels/index.js";
import { Session, type SessionOptions } from "./session.js";
import { VoiceAssistantWebSocketServer } from "./websocket-server.js";
import {
  createWorkspaceGitWatchSettingsReader,
  WorkspaceGitWatchCache,
  type WorkspaceGitWatchSettings,
} from "./session/workspace-git-observer/workspace-git-watch-policy.js";
import { TunnelManager } from "./tunnels/index.js";
import { OWNER_PERMISSIONS } from "./authorization/index.js";
import { asInternals, createStub } from "./test-utils/class-mocks.js";
import { createProviderSnapshotManagerStub } from "./test-utils/session-stubs.js";
import { WorkspaceScriptRuntimeStore } from "./workspace-script-runtime-store.js";
import type {
  WorkspaceGitListener,
  WorkspaceGitRuntimeSnapshot,
  WorkspaceGitService,
} from "./workspace-git-service.js";
import type { SessionOutboundMessage, WorkspaceDescriptorPayload } from "./messages.js";
import {
  createPersistedProjectRecord,
  createPersistedWorkspaceRecord,
} from "./workspace-registry.js";
import { createNoopWorkspaceGitService } from "./test-utils/workspace-git-service-stub.js";
import type { WorkspaceGitObserverService } from "./session/workspace-git-observer/workspace-git-observer-service.js";

interface SessionInternals {
  buildWorkspaceDescriptorMap: () => Promise<Map<string, unknown>>;
  workspaceGitObserver: WorkspaceGitObserverService;
  listAgentPayloads: () => Promise<unknown[]>;
}

// The observer's single public registration entry is syncObservers(descriptors); these
// integration tests drive it with a minimal git descriptor for one workspace, then push
// snapshots through the captured WorkspaceGitService listener.
function syncGitObserver(session: Session, cwd: string, workspaceId: string): void {
  asInternals<SessionInternals>(session).workspaceGitObserver.syncObservers([
    {
      id: workspaceId,
      workspaceDirectory: cwd,
      projectKind: "git",
    } as unknown as WorkspaceDescriptorPayload,
  ]);
}

type CheckoutStatusUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "checkout_status_update" }
>["payload"];
type WorkspaceUpdatePayload = Extract<
  SessionOutboundMessage,
  { type: "workspace_update" }
>["payload"];

function getWorkspaceUpdates(
  emitted: Array<{ type: string; payload: unknown }>,
): Array<{ type: "workspace_update"; payload: WorkspaceUpdatePayload }> {
  return emitted.filter((message) => message.type === "workspace_update") as Array<{
    type: "workspace_update";
    payload: WorkspaceUpdatePayload;
  }>;
}

const REPO_CWD = path.resolve("/tmp/repo");
const REPO_SUBSCRIPTION_REQUEST_ID = `subscription:${REPO_CWD}`;

function createWorkspaceRuntimeSnapshot(
  cwd: string,
  overrides?: {
    git?: Partial<WorkspaceGitRuntimeSnapshot["git"]>;
    forge?: Partial<WorkspaceGitRuntimeSnapshot["forge"]>;
  },
): WorkspaceGitRuntimeSnapshot {
  const base: WorkspaceGitRuntimeSnapshot = {
    cwd,
    git: {
      isGit: true,
      repoRoot: cwd,
      mainRepoRoot: null,
      currentBranch: "main",
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: false,
      isDirty: false,
      baseRef: "main",
      aheadBehind: { ahead: 0, behind: 0 },
      aheadOfOrigin: 0,
      behindOfOrigin: 0,
      hasRemote: true,
      diffStat: { additions: 1, deletions: 0 },
    },
    forge: {
      forge: "github",
      featuresEnabled: true,
      pullRequest: null,
      error: null,
    },
  };

  return {
    cwd,
    git: {
      ...base.git,
      ...overrides?.git,
    },
    forge: {
      ...base.forge,
      ...overrides?.forge,
      pullRequest:
        overrides?.forge && "pullRequest" in overrides.forge
          ? (overrides.forge.pullRequest ?? null)
          : base.forge.pullRequest,
      error:
        overrides?.forge && "error" in overrides.forge
          ? (overrides.forge.error ?? null)
          : base.forge.error,
    },
  };
}

function createSessionForWorkspaceGitWatchTests(options?: {
  paseoHome?: string;
  clientId?: string;
  cache?: WorkspaceGitWatchCache;
  autoArchive?: () => boolean;
  sharedGitService?: WorkspaceGitService;
  storedAgent?: (id: string) => Promise<unknown>;
  listAgents?: () => unknown[];
  lastUserMessageAtByWorkspace?: () => Promise<Map<string, string>>;
  onBranchChanged?: (
    workspaceId: string,
    oldBranch: string | null,
    newBranch: string | null,
  ) => void;
  tunnelManager?: TunnelManager;
  scriptRuntimeStore?: WorkspaceScriptRuntimeStore;
}): {
  session: Session;
  emitted: Array<{ type: string; payload: unknown }>;
  projects: Map<string, ReturnType<typeof createPersistedProjectRecord>>;
  workspaces: Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>;
  workspaceGitService: WorkspaceGitService & {
    registerWorkspace: ReturnType<typeof vi.fn>;

    getSnapshot: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    requestWorkingTreeWatch: ReturnType<typeof vi.fn>;
    scheduleRefreshForCwd: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
  };
  subscriptions: Array<{
    params: { cwd: string };
    listener: WorkspaceGitListener;
    unsubscribe: ReturnType<typeof vi.fn>;
  }>;
} {
  const emitted: Array<{ type: string; payload: unknown }> = [];
  const projects = new Map<string, ReturnType<typeof createPersistedProjectRecord>>();
  const workspaces = new Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>();
  const subscriptions: Array<{
    params: { cwd: string };
    listener: WorkspaceGitListener;
    unsubscribe: ReturnType<typeof vi.fn>;
  }> = [];
  const logger = {
    child: () => logger,
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
  const workspaceGitService = {
    ...createNoopWorkspaceGitService(),
    registerWorkspace: vi.fn((params: { cwd: string }, listener: WorkspaceGitListener) => {
      const unsubscribe = vi.fn();
      subscriptions.push({
        params,
        listener,
        unsubscribe,
      });
      return {
        unsubscribe,
      };
    }),

    getSnapshot: vi.fn(async (cwd: string) => createWorkspaceRuntimeSnapshot(cwd)),
    refresh: vi.fn(async () => {}),
    requestWorkingTreeWatch: vi.fn(async (cwd: string) => ({
      repoRoot: cwd,
      unsubscribe: vi.fn(),
    })),
    scheduleRefreshForCwd: vi.fn(),
    dispose: vi.fn(),
  };

  const listAgents = options?.listAgents ?? (() => []);
  const session = new Session({
    workspaceRuntimeStore: createWorkspaceRuntimeStore(),
    messageReceipts: createMessageReceiptsStub(),
    agentMessages: createAgentMessageDeliveryStub(),
    creationService: createTestCreationService(),
    clientId: options?.clientId ?? "test-client",
    permissions: OWNER_PERMISSIONS,
    onMessage: (message) => emitted.push(message as { type: string; payload: unknown }),
    logger: createStub<pino.Logger>(logger),
    downloadTokenStore: createStub<SessionOptions["downloadTokenStore"]>({}),
    pushNotifications: createStub<SessionOptions["pushNotifications"]>({}),
    paseoHome: options?.paseoHome ?? "/tmp/paseo-test",
    workspaceGitWatchCache: options?.cache,
    daemonConfigStore: createStub<SessionOptions["daemonConfigStore"]>({
      get: () => ({ autoArchiveAfterMerge: options?.autoArchive?.() ?? false }),
    }),
    agentManager: createStub<SessionOptions["agentManager"]>({
      subscribe: () => () => {},
      listAgents,
      listProviderSubagentActivity: () => [],
      getAgent: (id: string) =>
        listAgents().find(
          (agent) =>
            typeof agent === "object" && agent !== null && "id" in agent && agent.id === id,
        ) ?? null,
    }),
    agentStorage: createStub<SessionOptions["agentStorage"]>({
      onRecordChange: () => () => {},
      listAll: async () => [],
      listActive: async () => [],
      listByWorkspaces: async () => [],
      lastUserMessageAtByWorkspace:
        options?.lastUserMessageAtByWorkspace ?? (async () => new Map<string, string>()),
      get: options?.storedAgent ?? (async () => null),
    }),
    projectRegistry: createStub<SessionOptions["projectRegistry"]>({
      subscribeToMutations: () => () => {},
      initialize: async () => {},
      existsOnDisk: async () => true,
      list: async () => Array.from(projects.values()),
      get: async (projectId: string) => projects.get(projectId) ?? null,
      upsert: async (record: ReturnType<typeof createPersistedProjectRecord>) => {
        projects.set(record.projectId, record);
      },
      archive: async (projectId: string, archivedAt: string) => {
        const existing = projects.get(projectId);
        if (!existing) return;
        projects.set(projectId, { ...existing, archivedAt, updatedAt: archivedAt });
      },
      remove: async (projectId: string) => {
        projects.delete(projectId);
      },
    }),
    workspaceRegistry: createStub<SessionOptions["workspaceRegistry"]>({
      subscribeToMutations: () => () => {},
      subscribeBeforePublish: () => () => {},
      isPublicationDeferred: () => false,
      isBroadcastDeferred: () => false,
      waitForDeferredPublication: async () => false,
      initialize: async () => {},
      existsOnDisk: async () => true,
      listAll: async () => Array.from(workspaces.values()),
      listActive: async () =>
        Array.from(workspaces.values()).filter((record) => !record.archivedAt),
      get: async (workspaceId: string) => workspaces.get(workspaceId) ?? null,
      upsert: async (record: ReturnType<typeof createPersistedWorkspaceRecord>) => {
        workspaces.set(record.workspaceId, record);
      },
      archive: async (workspaceId: string, archivedAt: string) => {
        const existing = workspaces.get(workspaceId);
        if (!existing) return;
        workspaces.set(workspaceId, { ...existing, archivedAt, updatedAt: archivedAt });
      },
      remove: async (workspaceId: string) => {
        workspaces.delete(workspaceId);
      },
    }),
    checkoutDiffManager: createStub<SessionOptions["checkoutDiffManager"]>({
      subscribe: async () => ({
        initial: { cwd: "/tmp", files: [], error: null },
        unsubscribe: () => {},
      }),
      scheduleRefreshForCwd: () => {},
      onWorkspaceStateMayHaveChanged: () => {},
      invalidateForge: () => {},
      getMetrics: () => ({
        checkoutDiffTargetCount: 0,
        checkoutDiffSubscriptionCount: 0,
        checkoutDiffWatcherCount: 0,
        checkoutDiffFallbackRefreshTargetCount: 0,
      }),
      dispose: () => {},
    }),
    workspaceGitService: options?.sharedGitService ?? workspaceGitService,
    mcpBaseUrl: null,
    stt: null,
    tts: null,
    providerSnapshotManager: createProviderSnapshotManagerStub().manager,
    terminalManager: null,
    tunnelManager: options?.tunnelManager,
    scriptRuntimeStore: options?.scriptRuntimeStore,
    onBranchChanged: options?.onBranchChanged,
    getDaemonTcpPort: () => 6767,
  });

  asInternals<SessionInternals>(session).listAgentPayloads = async () => [];

  return {
    session,
    emitted,
    projects,
    workspaces,
    workspaceGitService,
    subscriptions,
  };
}

function seedGitWorkspace(input: {
  projects: Map<string, ReturnType<typeof createPersistedProjectRecord>>;
  workspaces: Map<string, ReturnType<typeof createPersistedWorkspaceRecord>>;
  projectId: string;
  workspaceId: string;
  cwd: string;
  name: string;
  kind?: "git" | "directory";
}) {
  input.projects.set(
    input.projectId,
    createPersistedProjectRecord({
      projectId: input.projectId,
      rootPath: input.cwd,
      displayName: "repo",
      kind: input.kind === "directory" ? "non_git" : "git",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
  input.workspaces.set(
    input.workspaceId,
    createPersistedWorkspaceRecord({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      cwd: input.cwd,
      displayName: input.name,
      kind: input.kind === "directory" ? "directory" : "local_checkout",
      createdAt: "2026-03-01T12:00:00.000Z",
      updatedAt: "2026-03-01T12:00:00.000Z",
    }),
  );
}

describe("workspace git watch in-use filter", () => {
  let paseoHome: string;
  let agents: { id: string; workspaceId: string }[];
  let prompts: Map<string, string>;
  let cache: WorkspaceGitWatchCache;
  let autoArchive: boolean;
  const readSettings = vi.fn<() => Promise<WorkspaceGitWatchSettings>>();
  const readPrompts = vi.fn<() => Promise<ReadonlyMap<string, string>>>();
  const storedAgent = vi.fn<(id: string) => Promise<unknown>>();
  const snapshots = new Map<string, WorkspaceGitRuntimeSnapshot>();
  let fixture: ReturnType<typeof createSessionForWorkspaceGitWatchTests>;

  beforeEach(() => {
    paseoHome = mkdtempSync(path.join(tmpdir(), "paseo-git-watch-"));
    agents = [];
    prompts = new Map();
    autoArchive = false;
    storedAgent.mockReset().mockResolvedValue(null);
    readSettings.mockReset().mockImplementation(
      createWorkspaceGitWatchSettingsReader({
        dir: path.join(paseoHome, "workspace-git-watch"),
        onError: vi.fn(),
      }),
    );
    readPrompts.mockReset().mockResolvedValue(prompts);
    cache = new WorkspaceGitWatchCache(readSettings, readPrompts);
    snapshots.clear();
    fixture = createSessionForWorkspaceGitWatchTests({
      paseoHome,
      cache,
      listAgents: () => agents,
      autoArchive: () => autoArchive,
      storedAgent,
      lastUserMessageAtByWorkspace: async () => prompts,
    });
    fixture.workspaceGitService.peekSnapshot = (cwd) => snapshots.get(cwd) ?? null;
  });

  afterEach(async () => {
    await fixture.session.cleanup();
    rmSync(paseoHome, { recursive: true, force: true });
  });

  function setMode(mode: "off" | "in-use", recentHours?: number) {
    const dir = path.join(paseoHome, "workspace-git-watch");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ mode, recentHours }));
  }

  function seed(name: string, directory = name, kind: "git" | "directory" = "git") {
    const cwd = path.join(paseoHome, directory);
    seedGitWorkspace({
      projects: fixture.projects,
      workspaces: fixture.workspaces,
      projectId: `project-${name}`,
      workspaceId: `ws-${name}`,
      cwd,
      name,
      kind,
    });
    return cwd;
  }

  async function subscribe(session = fixture.session) {
    await cache.refresh();
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });
    await session.refreshWorkspaceGitWatch();
  }

  test("the count matches what the observer service would watch", async () => {
    seed("a");
    seed("b", "a");
    seed("c");
    seed("d", "d", "directory");
    await subscribe();
    const count = fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount;
    expect(count).toBe(2);
    expect(fixture.session.getWorkspaceGitWatchPlan()?.targetCount).toBe(count);
  });

  test("with the switch off the watch list is today's list", async () => {
    const cwd = seed("a");
    await subscribe();
    expect(fixture.workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
      { cwd },
      expect.any(Function),
    );
    expect(fixture.session.getWorkspaceGitWatchPlan()).toEqual({
      clientId: "test-client",
      mode: "off",
      targetCount: 1,
      inUseTargetCount: 0,
    });
  });

  test("Given stale list paths, when checkout demand adds newer records, then counts match the combined watches", async () => {
    setMode("in-use");
    seed("list");
    seed("moved");
    seed("converted");
    for (const name of ["list", "moved", "converted", "checkout"]) {
      prompts.set(`ws-${name}`, new Date().toISOString());
    }
    await subscribe();
    fixture.workspaces.delete("ws-list");
    const moved = seed("moved", "new");
    seed("converted", "converted", "directory");
    const checkout = seed("checkout");
    await fixture.session.handleMessage({
      type: "session.events.set_subscription.request",
      requestId: "observe-active",
      events: ["checkout_status_update"],
    });
    await fixture.session.refreshWorkspaceGitWatch();
    const active = fixture.subscriptions
      .filter(({ unsubscribe }) => unsubscribe.mock.calls.length === 0)
      .map(({ params }) => params.cwd);
    expect(active.sort()).toEqual([path.join(paseoHome, "list"), moved, checkout].sort());
    expect(fixture.session.getWorkspaceGitWatchPlan()).toMatchObject({
      targetCount: active.length,
      inUseTargetCount: active.length,
    });
  });

  test("Given recent and focused archived agents, when switching off to in-use and back, then both targets count and stay watched", async () => {
    seed("recent");
    seed("focused");
    prompts.set("ws-recent", new Date(Date.now() - 3_600_000).toISOString());
    prompts.set("ws-focused", new Date(Date.now() - 48 * 3_600_000).toISOString());
    storedAgent.mockResolvedValue({
      id: "archived",
      workspaceId: "ws-focused",
      archivedAt: "2025-01-01T00:00:00Z",
    });
    await fixture.session.handleMessage({
      type: "client_heartbeat",
      deviceType: "mobile",
      focusedAgentId: "archived",
      lastActivityAt: new Date().toISOString(),
      appVisible: true,
    });
    await subscribe();
    for (const mode of ["off", "in-use", "off"] as const) {
      if (mode !== cache.settings.mode) {
        setMode(mode);
        await cache.refresh();
        await fixture.session.refreshWorkspaceGitWatch();
      }
      expect(fixture.session.getWorkspaceGitWatchPlan()).toMatchObject({
        mode,
        targetCount: 2,
        inUseTargetCount: 2,
      });
      expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(2);
    }
  });

  test("Given an unavailable prompt index, when switching off, then full demand returns without an estimate", async () => {
    setMode("in-use");
    const cwd = seed("a");
    await subscribe();
    expect(fixture.subscriptions).toHaveLength(0);
    readPrompts.mockRejectedValue(new Error("Prompt index unavailable"));
    setMode("off");
    await cache.refresh();
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.subscriptions[0]?.params.cwd).toBe(cwd);
    expect(fixture.session.getWorkspaceGitWatchPlan()).toMatchObject({
      mode: "off",
      targetCount: 1,
      inUseTargetCount: null,
    });
  });

  test("Given a failed initial prompt lookup, when in-use is requested, then registration keeps the previous full policy until recovery", async () => {
    setMode("in-use");
    seed("idle");
    readPrompts.mockRejectedValueOnce(new Error("Prompt index unavailable"));
    await subscribe();
    expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(1);
    expect(fixture.session.getWorkspaceGitWatchPlan()?.inUseTargetCount).toBeNull();
    await cache.refresh();
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
    expect(fixture.session.getWorkspaceGitWatchPlan()?.inUseTargetCount).toBe(0);
  });

  test("Given an unloaded agent lookup fails, when in-use and then off, then watches hold and then restore without stale estimates", async () => {
    setMode("in-use");
    seed("idle");
    await subscribe();
    await fixture.session.handleMessage({
      type: "agent.timeline.set_subscription.request",
      requestId: "timeline",
      agentIds: ["unloaded"],
    });
    storedAgent.mockRejectedValue(new Error("Agent unavailable"));
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
    expect(fixture.session.getWorkspaceGitWatchPlan()?.inUseTargetCount).toBeNull();
    setMode("off");
    await cache.refresh();
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(1);
    expect(fixture.session.getWorkspaceGitWatchPlan()?.inUseTargetCount).toBeNull();
  });

  test("Given auto archive and in-use mode, when the prompt lookup fails, then the plan still counts all demand as kept", async () => {
    autoArchive = true;
    setMode("in-use");
    seed("idle");
    readPrompts.mockRejectedValueOnce(new Error("Prompt index unavailable"));
    await subscribe();
    expect(fixture.session.getWorkspaceGitWatchPlan()).toMatchObject({
      mode: "in-use",
      targetCount: 1,
      inUseTargetCount: 1,
      reason: "autoArchiveAfterMerge",
    });
  });

  test("Given auto archive, when an idle checkout has no pull request, then all demand stays watched", async () => {
    autoArchive = true;
    setMode("in-use");
    const open = seed("a");
    const unknown = seed("b");
    const none = seed("c");
    const pullRequest = createStub<
      NonNullable<WorkspaceGitRuntimeSnapshot["forge"]["pullRequest"]>
    >({
      state: "open",
      isMerged: false,
    });
    snapshots.set(open, createWorkspaceRuntimeSnapshot(open, { forge: { pullRequest } }));
    snapshots.set(none, createWorkspaceRuntimeSnapshot(none));
    await subscribe();
    expect(fixture.subscriptions.map(({ params }) => params.cwd).sort()).toEqual([
      open,
      unknown,
      none,
    ]);
    expect(fixture.session.getWorkspaceGitWatchPlan()).toMatchObject({
      targetCount: 3,
      inUseTargetCount: 3,
      reason: "autoArchiveAfterMerge",
    });
    autoArchive = false;
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
  });

  test("Given a warm snapshot, when registering from cold start with filtering off, then nothing replays", async () => {
    const cwd = seed("a");
    snapshots.set(cwd, createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "warm" } }));
    await subscribe();
    expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(1);
    expect(fixture.emitted.filter((msg) => msg.type === "checkout_status_update")).toEqual([]);
  });

  test.each(["focus tick", "full reconcile", "single sync"] as const)(
    "Given B keeps a checkout warm and A misses a branch change, when A returns via %s, then only A catches up once",
    async (trigger) => {
      setMode("in-use");
      const cwd = seed("a");
      storedAgent.mockResolvedValue({
        id: "archived",
        workspaceId: "ws-a",
        archivedAt: "2025-01-01T00:00:00Z",
      });
      const other = createSessionForWorkspaceGitWatchTests({
        paseoHome,
        clientId: "other",
        cache,
        sharedGitService: fixture.workspaceGitService,
        storedAgent,
      });
      try {
        seedGitWorkspace({
          projects: other.projects,
          workspaces: other.workspaces,
          projectId: "project-a",
          workspaceId: "ws-a",
          name: "a",
          cwd,
        });
        await other.session.handleMessage({
          type: "agent.timeline.set_subscription.request",
          requestId: "timeline",
          agentIds: ["archived"],
        });
        await subscribe(other.session);
        await subscribe();
        expect(other.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(1);
        expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
        const latest = createWorkspaceRuntimeSnapshot(cwd, { git: { currentBranch: "latest" } });
        snapshots.set(cwd, latest);
        fixture.subscriptions[0]?.listener(latest);
        other.emitted.length = 0;
        fixture.emitted.length = 0;
        if (trigger === "focus tick") {
          await fixture.session.handleMessage({
            type: "client_heartbeat",
            deviceType: "mobile",
            focusedAgentId: "archived",
            lastActivityAt: new Date().toISOString(),
            appVisible: true,
          });
          await fixture.session.refreshWorkspaceGitWatch();
        } else {
          agents.push({ id: "loaded", workspaceId: "ws-a" });
          if (trigger === "full reconcile") {
            await fixture.session.handleMessage({
              type: "session.events.set_subscription.request",
              requestId: "observe-active",
              events: ["checkout_status_update"],
            });
          } else {
            await fixture.session.syncWorkspaceGitObserverForWorkspace(
              fixture.workspaces.get("ws-a")!,
            );
          }
        }
        expect(
          fixture.emitted.filter((msg) => msg.type === "checkout_status_update"),
        ).toMatchObject([{ payload: { cwd, currentBranch: "latest" } }]);
        await fixture.session.refreshWorkspaceGitWatch();
        await other.session.refreshWorkspaceGitWatch();
        expect(
          fixture.emitted.filter((msg) => msg.type === "checkout_status_update"),
        ).toMatchObject([{ payload: { cwd, currentBranch: "latest" } }]);
        expect(other.emitted.filter((msg) => msg.type === "checkout_status_update")).toEqual([]);
      } finally {
        await other.session.cleanup();
      }
    },
  );

  test("Given a stalled settings read, when subscribing and syncing, then registration proceeds without it", async () => {
    const cwd = seed("a");
    readSettings.mockReturnValueOnce(Promise.withResolvers<WorkspaceGitWatchSettings>().promise);
    void cache.refresh();
    await fixture.session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });
    expect(fixture.subscriptions[0]?.params.cwd).toBe(cwd);
    expect(fixture.session.getWorkspaceGitWatchPlan()).toBeNull();
    const added = seed("b");
    await fixture.session.syncWorkspaceGitObserverForWorkspace(fixture.workspaces.get("ws-b")!);
    expect(fixture.subscriptions[1]?.params.cwd).toBe(added);
    expect(readSettings).toHaveBeenCalledOnce();
  });

  test("Given off mode, when a subscription is released during single sync, then no watch survives", async () => {
    const { session, workspaces, emitted } = fixture;
    const source = {};
    session.updateClientCapabilities({ owned_subscriptions: true }, source);
    await session.handleMessage(
      { type: "fetch_workspaces_request", requestId: "list", subscribe: {} },
      source,
    );
    const response = emitted.find((msg) => msg.type === "fetch_workspaces_response");
    const payload = response?.payload;
    if (
      !payload ||
      typeof payload !== "object" ||
      !("subscriptionId" in payload) ||
      typeof payload.subscriptionId !== "string"
    ) {
      throw new Error("Missing subscription ID in fetch_workspaces_response");
    }
    const { subscriptionId } = payload;
    const cwd = seed("a");
    const describeRecord = vi.spyOn(
      asInternals<{ describeWorkspaceRecord: () => Promise<WorkspaceDescriptorPayload> }>(session),
      "describeWorkspaceRecord",
    );
    const sync = session.syncWorkspaceGitObserverForWorkspace(workspaces.get("ws-a")!);
    // Queue the release immediately after the descriptor resolves: no extra yield may split
    // the demand check from registration.
    await describeRecord.mock.results[0]?.value;
    const registered = fixture.subscriptions[0]?.params.cwd;
    await session.handleMessage(
      { type: "subscription.release.request", requestId: "release", subscriptionId },
      source,
    );
    await sync;
    await session.refreshWorkspaceGitWatch();
    expect(registered).toBe(cwd);
    expect(session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
    expect(session.getWorkspaceGitWatchPlan()?.targetCount).toBe(0);
  });

  test.each(["1e10", "0", "-1", '"24"', "1e999", "Infinity"])(
    "Given invalid recentHours %s, when subscribing, then the full watch survives",
    async (hours) => {
      const cwd = seed("a");
      const dir = path.join(paseoHome, "workspace-git-watch");
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "settings.json"), `{"mode":"in-use","recentHours":${hours}}`);
      await subscribe();
      expect(fixture.session.getWorkspaceGitWatchPlan()?.mode).toBe("off");
      expect(fixture.subscriptions[0]?.params.cwd).toBe(cwd);
      expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(1);
    },
  );

  test("a prompt expires at the custom recentHours cutoff", async () => {
    setMode("in-use", 6);
    seed("a");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const now = Date.now();
      prompts.set("ws-a", new Date(now - 6 * 3_600_000).toISOString());
      await subscribe();
      expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(1);
      vi.setSystemTime(now + 1);
      await fixture.session.refreshWorkspaceGitWatch();
      expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("the server timer refreshes once per tick and skips ticks until re-application finishes", async () => {
    setMode("in-use");
    seed("a");
    await subscribe();
    await fixture.session.handleMessage({
      type: "agent.timeline.set_subscription.request",
      requestId: "timeline",
      agentIds: ["unloaded"],
    });
    const lookup = Promise.withResolvers<{ workspaceId: string }>();
    storedAgent.mockReturnValueOnce(lookup.promise);
    readSettings.mockClear().mockResolvedValue(cache.settings);
    readPrompts.mockClear();
    const connection = { session: fixture.session };
    const server = asInternals<{
      startRuntimeMetricsInterval: () => void;
      runtimeMetricsInterval: ReturnType<typeof setInterval>;
      eventLoopDelayMonitor: { disable: () => void };
    }>(
      Object.assign(Object.create(VoiceAssistantWebSocketServer.prototype), {
        externalSessionsByKey: new Map([
          ["first", connection],
          ["alias", connection],
        ]),
        workspaceGitWatchCache: cache,
        flushRuntimeMetrics: vi.fn(),
        suspendGapDetector: { start: vi.fn() },
        logger: { warn: vi.fn() },
      }),
    );
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      server.startRuntimeMetricsInterval();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(readSettings).toHaveBeenCalledOnce();
      expect(readPrompts).toHaveBeenCalledOnce();
      expect(storedAgent).toHaveBeenCalledOnce();
      lookup.resolve({ workspaceId: "ws-a" });
      await vi.advanceTimersByTimeAsync(0);
      expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(readSettings).toHaveBeenCalledTimes(2);
      expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
    } finally {
      clearInterval(server.runtimeMetricsInterval);
      server.eventLoopDelayMonitor.disable();
      vi.useRealTimers();
    }
  });

  test("with the switch on only in-use workspaces are watched", async () => {
    setMode("in-use");
    const a = seed("a");
    const b = seed("b");
    seed("c");
    agents.push({ id: "agent-a", workspaceId: "ws-a" });
    prompts.set("ws-b", new Date(Date.now() - 3_600_000).toISOString());
    prompts.set("ws-c", new Date(Date.now() - 48 * 3_600_000).toISOString());
    await subscribe();
    expect(fixture.subscriptions.map(({ params }) => params.cwd).sort()).toEqual([a, b]);
    expect(fixture.session.getWorkspaceGitWatchPlan()).toMatchObject({
      mode: "in-use",
      targetCount: 3,
      inUseTargetCount: 2,
    });
  });

  test("a workspace gains its watch when it becomes in use and loses it when it stops", async () => {
    setMode("in-use");
    const cwd = seed("c");
    await subscribe();
    expect(fixture.subscriptions).toHaveLength(0);
    agents.push({ id: "agent-c", workspaceId: "ws-c" });
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.subscriptions[0]?.params.cwd).toBe(cwd);
    agents = [];
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.subscriptions[0]?.unsubscribe).toHaveBeenCalledOnce();
    expect(fixture.session.getRuntimeMetrics().workspaceGitWatchedDirectoryCount).toBe(0);
  });

  test("turning the switch off restores today's list without a restart", async () => {
    setMode("in-use");
    const cwd = seed("c");
    await subscribe();
    expect(fixture.subscriptions).toHaveLength(0);
    setMode("off");
    await cache.refresh();
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.subscriptions[0]?.params.cwd).toBe(cwd);
    expect(fixture.session.getWorkspaceGitWatchPlan()?.mode).toBe("off");
  });

  test("deleting the settings file restores all watches on the next refresh", async () => {
    setMode("in-use");
    const cwd = seed("a");
    await subscribe();
    expect(fixture.subscriptions).toHaveLength(0);
    rmSync(path.join(paseoHome, "workspace-git-watch", "settings.json"));
    await cache.refresh();
    await fixture.session.refreshWorkspaceGitWatch();
    expect(fixture.subscriptions[0]?.params.cwd).toBe(cwd);
  });
});

describe("workspace git watch targets", () => {
  test("emits one workspace_update when the workspace git service emits a changed snapshot", async () => {
    const { session, emitted, projects, workspaces, workspaceGitService, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    const sessionAny = asInternals<SessionInternals>(session);
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });

    let descriptor = {
      id: "ws-10",
      projectId: "proj-1",
      projectDisplayName: "repo",
      projectRootPath: REPO_CWD,
      projectKind: "git",
      workspaceKind: "local_checkout",
      name: "main",
      status: "done",
      activityAt: null,
      diffStat: { additions: 1, deletions: 0 },
      workspaceDirectory: REPO_CWD,
    };

    sessionAny.buildWorkspaceDescriptorMap = async () => new Map([[descriptor.id, descriptor]]);

    syncGitObserver(session, REPO_CWD, "ws-10");

    expect(workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
      { cwd: REPO_CWD },
      expect.any(Function),
    );

    descriptor = {
      ...descriptor,
      name: "renamed-branch",
    };

    subscriptions[0]?.listener(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        git: {
          currentBranch: "renamed-branch",
        },
      }),
    );

    await vi.waitFor(() => expect(getWorkspaceUpdates(emitted)).toHaveLength(1));

    const workspaceUpdates = getWorkspaceUpdates(emitted);
    expect(workspaceUpdates).toHaveLength(1);
    expect(workspaceUpdates[0]?.payload).toMatchObject({
      kind: "upsert",
      workspace: {
        id: "ws-10",
        name: "renamed-branch",
        diffStat: { additions: 1, deletions: 0 },
      },
    });

    await session.cleanup();
  });

  test("emits checkout_status_update to a client subscribed to the workspace git target", async () => {
    const { session, emitted, projects, workspaces, workspaceGitService, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });

    syncGitObserver(session, REPO_CWD, "ws-10");
    emitted.length = 0;

    subscriptions[0]?.listener(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        git: {
          currentBranch: "feature/server-push",
          isDirty: true,
          aheadBehind: { ahead: 3, behind: 1 },
          aheadOfOrigin: 3,
          behindOfOrigin: 1,
        },
      }),
    );

    const statusUpdates = emitted.filter(
      (message) => message.type === "checkout_status_update",
    ) as Array<{ type: "checkout_status_update"; payload: CheckoutStatusUpdatePayload }>;
    expect(statusUpdates).toHaveLength(1);
    expect(statusUpdates[0]?.payload).toMatchObject({
      cwd: REPO_CWD,
      isGit: true,
      repoRoot: REPO_CWD,
      currentBranch: "feature/server-push",
      isDirty: true,
      baseRef: "main",
      aheadBehind: { ahead: 3, behind: 1 },
      aheadOfOrigin: 3,
      behindOfOrigin: 1,
      hasRemote: true,
      remoteUrl: "https://github.com/acme/repo.git",
      isPaseoOwnedWorktree: false,
      error: null,
      requestId: REPO_SUBSCRIPTION_REQUEST_ID,
    });
    expect(workspaceGitService.registerWorkspace).toHaveBeenCalledWith(
      { cwd: REPO_CWD },
      expect.any(Function),
    );

    await session.cleanup();
  });

  test("archiving a workspace closes its active service tunnels", async () => {
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId: "ws-10",
      scriptName: "app",
      type: "service",
      lifecycle: "running",
      terminalId: "term-app",
      exitCode: null,
      port: 4321,
    });
    const tunnelManager = new TunnelManager();
    const closedExposures: string[] = [];
    tunnelManager.registerProvider({
      id: "cloudflared",
      pluginId: "cloudflared-tunnel",
      label: "Cloudflare Tunnel",
      status: async () => ({ status: "available" }),
      open(exposureId, _target, callbacks) {
        callbacks.onEvent({
          type: "ready",
          url: "https://app.trycloudflare.com",
          stability: "ephemeral",
        });
        return {
          async close() {
            closedExposures.push(exposureId);
            callbacks.onClosed();
          },
        };
      },
    });
    const wsExposureId = buildServiceTunnelExposureId("ws-10", "app");
    const otherExposureId = buildServiceTunnelExposureId("ws-other", "app");
    await tunnelManager.expose({
      id: wsExposureId,
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 4321,
    });
    await tunnelManager.expose({
      id: otherExposureId,
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 4322,
    });

    const { session, projects, workspaces } = createSessionForWorkspaceGitWatchTests({
      tunnelManager,
      scriptRuntimeStore: runtimeStore,
    });
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: "/tmp/repo",
      name: "feature-1",
    });

    await asInternals<{ archiveWorkspaceRecord(workspaceId: string): Promise<void> }>(
      session,
    ).archiveWorkspaceRecord("ws-10");

    expect(closedExposures).toEqual([wsExposureId]);
    expect(tunnelManager.getExposure(wsExposureId)).toBeNull();
    expect(tunnelManager.getExposure(otherExposureId)).not.toBeNull();
    expect(runtimeStore.listForWorkspace("ws-10")).toEqual([]);
    await tunnelManager.closeAll();
    await session.cleanup();
  });

  test("archiving a workspace clears its script runtime entries by opaque workspace id", async () => {
    const runtimeStore = new WorkspaceScriptRuntimeStore();
    runtimeStore.set({
      workspaceId: "ws-10",
      scriptName: "app",
      type: "service",
      lifecycle: "running",
      terminalId: "term-app",
      exitCode: null,
    });

    const { session, projects, workspaces } = createSessionForWorkspaceGitWatchTests({
      scriptRuntimeStore: runtimeStore,
    });
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: "/tmp/repo",
      name: "main",
    });

    await asInternals<{ archiveWorkspaceRecord: (workspaceId: string) => Promise<void> }>(
      session,
    ).archiveWorkspaceRecord("ws-10");

    expect(runtimeStore.listForWorkspace("ws-10")).toEqual([]);

    await session.cleanup();
  });

  test("archiving a workspace releases its git watch subscription for the directory", async () => {
    const { session, projects, workspaces, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    const sessionAny = asInternals<
      SessionInternals & { archiveWorkspaceRecord: (workspaceId: string) => Promise<void> }
    >(session);
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });

    syncGitObserver(session, REPO_CWD, "ws-10");
    expect(subscriptions).toHaveLength(1);

    await sessionAny.archiveWorkspaceRecord("ws-10");

    // Re-observing the directory establishes a fresh subscription only if archive
    // tore down the prior one, which is keyed by cwd — not the opaque workspace id.
    syncGitObserver(session, REPO_CWD, "ws-10");
    expect(subscriptions).toHaveLength(2);

    await session.cleanup();
  });

  test("embeds PR status in checkout_status_update for GitHub-inclusive snapshot pushes", async () => {
    const { session, emitted, projects, workspaces, subscriptions } =
      createSessionForWorkspaceGitWatchTests();
    seedGitWorkspace({
      projects,
      workspaces,
      projectId: "proj-1",
      workspaceId: "ws-10",
      cwd: REPO_CWD,
      name: "main",
    });
    await session.handleMessage({
      type: "fetch_workspaces_request",
      requestId: "workspace-demand",
      subscribe: {},
    });

    syncGitObserver(session, REPO_CWD, "ws-10");
    emitted.length = 0;

    subscriptions[0]?.listener(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        forge: {
          featuresEnabled: true,
          pullRequest: {
            number: 456,
            url: "https://github.com/acme/repo/pull/456",
            title: "Runtime centralization",
            state: "open",
            baseRefName: "main",
            headRefName: "workspace-git-service",
            isMerged: false,
            checks: [
              {
                name: "test",
                status: "success",
                url: "https://github.com/acme/repo/actions/runs/1",
              },
            ],
            checksStatus: "success",
            reviewDecision: "approved",
            forgeSpecific: {
              forge: "github",
              mergeStateStatus: "CLEAN",
              autoMergeRequest: null,
              viewerCanEnableAutoMerge: true,
              viewerCanDisableAutoMerge: false,
              viewerCanMergeAsAdmin: false,
              viewerCanUpdateBranch: true,
              repository: {
                autoMergeAllowed: true,
                mergeCommitAllowed: true,
                squashMergeAllowed: true,
                rebaseMergeAllowed: false,
                viewerDefaultMergeMethod: "SQUASH",
              },
              isMergeQueueEnabled: false,
              isInMergeQueue: false,
            },
          },
          error: null,
        },
      }),
    );

    const statusUpdate = emitted.find((message) => message.type === "checkout_status_update") as
      | { payload: CheckoutStatusUpdatePayload }
      | undefined;
    expect(statusUpdate?.payload.prStatus).toEqual({
      cwd: REPO_CWD,
      status: {
        forge: "github",
        number: 456,
        url: "https://github.com/acme/repo/pull/456",
        title: "Runtime centralization",
        state: "open",
        repoOwner: undefined,
        repoName: undefined,
        baseRefName: "main",
        headRefName: "workspace-git-service",
        isMerged: false,
        mergeable: "UNKNOWN",
        isDraft: false,
        checks: [
          {
            name: "test",
            status: "success",
            url: "https://github.com/acme/repo/actions/runs/1",
          },
        ],
        checksStatus: "success",
        reviewDecision: "approved",
        forgeSpecific: {
          forge: "github",
          mergeStateStatus: "CLEAN",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: true,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: true,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
            viewerDefaultMergeMethod: "SQUASH",
          },
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
        github: {
          mergeStateStatus: "CLEAN",
          autoMergeRequest: null,
          viewerCanEnableAutoMerge: true,
          viewerCanDisableAutoMerge: false,
          viewerCanMergeAsAdmin: false,
          viewerCanUpdateBranch: true,
          repository: {
            autoMergeAllowed: true,
            mergeCommitAllowed: true,
            squashMergeAllowed: true,
            rebaseMergeAllowed: false,
            viewerDefaultMergeMethod: "SQUASH",
          },
          isMergeQueueEnabled: false,
          isInMergeQueue: false,
        },
      },
      forge: "github",
      authState: undefined,
      githubFeaturesEnabled: true,
      error: null,
      requestId: REPO_SUBSCRIPTION_REQUEST_ID,
    });

    await session.cleanup();
  });

  test("checkout_pr_status_request reads pull request status from the workspace git service snapshot", async () => {
    const { session, emitted, workspaceGitService } = createSessionForWorkspaceGitWatchTests();

    workspaceGitService.getSnapshot.mockResolvedValue(
      createWorkspaceRuntimeSnapshot(REPO_CWD, {
        forge: {
          featuresEnabled: true,
          pullRequest: {
            url: "https://github.com/acme/repo/pull/456",
            title: "Runtime centralization",
            state: "merged",
            baseRefName: "main",
            headRefName: "workspace-git-service",
            isMerged: true,
          },
        },
      }),
    );

    await session.handleMessage({
      type: "checkout_pr_status_request",
      cwd: REPO_CWD,
      requestId: "req-pr-status",
    });

    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(REPO_CWD);
    expect(
      emitted.find((message) => message.type === "checkout_pr_status_response")?.payload,
    ).toEqual({
      cwd: REPO_CWD,
      status: {
        forge: "github",
        number: undefined,
        url: "https://github.com/acme/repo/pull/456",
        title: "Runtime centralization",
        state: "merged",
        repoOwner: undefined,
        repoName: undefined,
        baseRefName: "main",
        headRefName: "workspace-git-service",
        isMerged: true,
        mergeable: "UNKNOWN",
        isDraft: false,
        checks: [],
        checksStatus: undefined,
        reviewDecision: undefined,
      },
      forge: "github",
      authState: undefined,
      githubFeaturesEnabled: true,
      error: null,
      requestId: "req-pr-status",
    });
  });

  test("checkout_pr_status_request reads cached snapshot without forcing a refresh", async () => {
    const { session, emitted, workspaceGitService } = createSessionForWorkspaceGitWatchTests();

    await session.handleMessage({
      type: "checkout_pr_status_request",
      cwd: REPO_CWD,
      requestId: "req-pr-cached",
    });

    expect(workspaceGitService.refresh).not.toHaveBeenCalled();
    expect(workspaceGitService.getSnapshot).toHaveBeenCalledWith(REPO_CWD);
    expect(emitted.find((message) => message.type === "checkout_pr_status_response")).toBeDefined();
  });
});
