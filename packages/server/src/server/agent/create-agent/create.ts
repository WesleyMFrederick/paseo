import type { AgentSubscriptions } from "../agent-subscriptions/index.js";
import type { AgentMessageDelivery, AgentPromptSource } from "../agent-messages/index.js";
import type { ThreadQueue } from "../thread-queue/index.js";
import type { DaemonCaller } from "../../authorization/index.js";
import type { Logger } from "pino";

import type { TerminalManager } from "../../../terminal/terminal-manager.js";
import type { CreatePaseoWorktreeInput } from "../../paseo-worktree-service.js";
import { expandUserPath, resolvePathFromBase } from "../../path-utils.js";
import { toWorktreeRequestError } from "../../worktree-errors.js";
import type {
  CreatePaseoWorktreeWorkflowFn,
  CreatePaseoWorktreeWorkflowResult,
} from "../../worktree-session.js";
import type { AgentAttachment, FirstAgentContext } from "../../messages.js";
import type { AgentManager, CreateAgentOptions, ManagedAgent } from "../agent-manager.js";
import type { AgentPromptInput, AgentRunOptions, AgentSessionConfig } from "../agent-sdk-types.js";
import type { AgentStorage } from "../agent-storage.js";
import type { AgentOwner } from "../agent-owner.js";
import type { ProviderSnapshotManager } from "../provider-snapshot-manager.js";
import { startCreatedAgentInitialPrompt } from "../agent-prompt.js";
import { resolveCreateAgentTitles } from "../create-agent-title.js";
import { resolveAgentPrompt, type ResolvedAgentPrompt } from "../prompt-attachments.js";
import { resolveClientMessageId } from "../../client-message-id.js";
import { resolveRequiredProviderModel, type ResolvedProviderModel } from "../mcp-shared.js";
import {
  inheritAgentBackground,
  inheritWorkspaceBackground,
  resolveCreateAgentIntent,
} from "./intent.js";
import type {
  ProviderOptions,
  UploadedImage,
  UserMessageAuthor,
} from "@getpaseo/protocol/agent-types";
import { foldFeatureValues, type LegacyFeatureValues } from "../option-controls.js";

/** How a workspace this creation makes inherits its creator's visibility. */
interface McpWorkspaceIntent {
  background?: boolean;
  callerWorkspaceId?: string;
}

export interface CreateAgentCommandDependencies {
  agentMessages?: Pick<AgentMessageDelivery, "enqueue">;
  threadQueue?: ThreadQueue;
  agentSubscriptions?: AgentSubscriptions;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  logger: Logger;
  paseoHome?: string;
  worktreesRoot?: string;
  terminalManager?: TerminalManager | null;
  providerSnapshotManager: Pick<ProviderSnapshotManager, "resolveCreateConfig">;
  createPaseoWorktree?: CreatePaseoWorktreeWorkflowFn;
  // Mints a fresh directory workspace for a cwd and returns its id.
  ensureWorkspaceForCreate?: EnsureWorkspaceForCreate;
}

// `signal` aborts the mint up to the moment the workspace is saved.
export type EnsureWorkspaceForCreate = (
  cwd: string,
  firstAgentContext?: FirstAgentContext,
  context?: { background?: boolean; callerWorkspaceId?: string; signal?: AbortSignal },
) => Promise<string>;

export interface CreateAgentFromSessionInput {
  kind: "session";
  onAgentReady?: (agent: ManagedAgent) => Promise<void>;
  agentId?: string;
  /** Wire configs from older clients can still carry `featureValues`; they are folded on entry. */
  config: AgentSessionConfig & LegacyFeatureValues;
  workspaceId: string;
  background: boolean;
  initialPrompt?: string;
  source?: AgentPromptSource;
  /** The account that sent the initial prompt. Leave unset when an agent creates this one. */
  author?: UserMessageAuthor;
  caller?: DaemonCaller;
  clientMessageId?: string;
  outputSchema?: Record<string, unknown>;
  images?: Array<{ data: string; mimeType: string }>;
  attachments?: AgentAttachment[];
  resolvedPrompt?: ResolvedAgentPrompt;
  labels: Record<string, string>;
  metadata?: CreateAgentOptions["metadata"];
  env?: Record<string, string>;
  provisionalTitle: string | null;
  firstAgentContext: FirstAgentContext;
}

export interface CreateAgentFromMcpInput {
  kind: "mcp";
  provider: string;
  title: string;
  initialPrompt?: string;
  config?: Partial<AgentSessionConfig>;
  cwd?: string;
  workspaceId?: string;
  /**
   * Mints the placement workspace when `workspaceId` is not set. Called only after the provider
   * config resolves and the signal is not aborted, so a timed-out or cancelled create writes nothing.
   */
  createWorkspace?: (signal?: AbortSignal) => Promise<string>;
  thinking?: string;
  providerOptions?: ProviderOptions;
  labels?: Record<string, string>;
  mode?: string;
  unattended?: boolean;
  promptFailure?: CreateAgentPromptFailureMode;
  subscribe: boolean;
  internal?: boolean;
  /** Omitted with a caller, the caller agent's own background applies. */
  background?: boolean;
  detached?: boolean;
  owner?: AgentOwner;
  env?: Record<string, string>;
  onCreated?: (created: {
    agentId: string;
    createdWorktree: CreatePaseoWorktreeWorkflowResult | null;
  }) => void;
  onWorktreeCreated?: (createdWorktree: CreatePaseoWorktreeWorkflowResult) => void;
  callerAgentId?: string;
  caller?: DaemonCaller;
  callerContext?: {
    lockedCwd?: string;
    allowCustomCwd?: boolean;
    childAgentDefaultLabels?: Record<string, string>;
  } | null;
  /** Aborting it before the agent is created cancels the create; nothing is created after. */
  signal?: AbortSignal;

  worktree?: {
    worktreeName?: string;
    branchName?: string;
    baseBranch?: string;
    refName?: string;
    action?: "branch-off" | "checkout";
    githubPrNumber?: number;
  };
}

export type CreateAgentCommandInput = CreateAgentFromSessionInput | CreateAgentFromMcpInput;
export type CreateAgentPromptFailureMode = "throw" | "log" | "return-error";

export interface CreateAgentCommandResult {
  snapshot: ManagedAgent;
  liveSnapshot: ManagedAgent;
  initialPromptStarted: boolean;
  initialPromptHeld: boolean;
  heldNotice?: string;
  initialPromptError: unknown | null;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

export type BoundCreateAgentCommand = (
  input: CreateAgentCommandInput,
) => Promise<CreateAgentCommandResult>;

function requireResolvedWorkspaceId(workspaceId: string | undefined): string {
  if (!workspaceId) {
    throw new Error("createAgentCommand requires a resolved workspaceId");
  }
  return workspaceId;
}

export function formatProviderModel(provider: string, model: string | null | undefined): string {
  if (!model || provider.includes("/")) {
    return provider;
  }
  return `${provider}/${model}`;
}

function resolveProviderModel(providerValue: string): ResolvedProviderModel {
  const providerInput = providerValue.trim();
  if (providerInput.includes("/")) {
    return resolveRequiredProviderModel(providerInput);
  }
  if (!providerInput) {
    throw new Error("provider is required");
  }
  return { provider: providerInput, model: undefined };
}

interface ResolvedCreateAgent {
  config: AgentSessionConfig;
  createOptions: CreateAgentOptions;
  prompt?: AgentPromptInput;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  author?: UserMessageAuthor;
  caller?: DaemonCaller;
  runOptions?: AgentRunOptions;
  promptFailure: CreateAgentPromptFailureMode;
  promptLogger?: Logger;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}

export async function createAgentCommand(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentCommandInput,
): Promise<CreateAgentCommandResult> {
  const resolved =
    input.kind === "session"
      ? await resolveSessionCreateAgent(dependencies, input)
      : await resolveMcpCreateAgent(dependencies, input);

  if (input.kind === "mcp") input.signal?.throwIfAborted();
  const snapshot = await dependencies.agentManager.createAgent(
    resolved.config,
    input.kind === "session" ? input.agentId : undefined,
    resolved.createOptions,
  );

  if (input.kind === "session") await input.onAgentReady?.(snapshot);

  let liveSnapshot = snapshot;
  let initialPromptStarted = false;
  let initialPromptHeld = false;
  let heldNotice: string | undefined;
  let initialPromptError: unknown | null = null;
  if (input.kind === "mcp") {
    input.onCreated?.({ agentId: snapshot.id, createdWorktree: resolved.createdWorktree ?? null });
  }
  const subscriberAgentId =
    input.kind === "mcp" && input.subscribe && input.callerAgentId
      ? input.callerAgentId
      : undefined;
  if (input.kind === "mcp" && input.subscribe && input.callerAgentId) {
    await requireAgentSubscriptions(dependencies).subscribe({
      subscriberAgentId: input.callerAgentId,
      targetAgentId: snapshot.id,
      boundToParent: !(input.detached ?? false),
      initialState: { kind: resolved.prompt === undefined ? "created" : "starting" },
    });
  }

  if (resolved.prompt !== undefined) {
    const dispatched = await dispatchInitialPrompt({
      dependencies,
      resolved,
      snapshot,
      subscriberAgentId,
    });
    liveSnapshot = dispatched.liveSnapshot;
    initialPromptStarted = dispatched.initialPromptStarted;
    initialPromptHeld = dispatched.initialPromptHeld;
    heldNotice = dispatched.heldNotice;
    initialPromptError = dispatched.initialPromptError;
  }

  return {
    snapshot,
    liveSnapshot,
    initialPromptStarted,
    initialPromptHeld,
    heldNotice,
    initialPromptError,
    ...(resolved.createdWorktree ? { createdWorktree: resolved.createdWorktree } : {}),
  };
}

async function dispatchInitialPrompt(input: {
  dependencies: CreateAgentCommandDependencies;
  resolved: ResolvedCreateAgent;
  snapshot: ManagedAgent;
  subscriberAgentId: string | undefined;
}): Promise<{
  liveSnapshot: ManagedAgent;
  initialPromptStarted: boolean;
  initialPromptHeld: boolean;
  heldNotice: string | undefined;
  initialPromptError: unknown | null;
}> {
  const { dependencies, resolved, snapshot, subscriberAgentId } = input;
  try {
    const receipt = await holdInitialPrompt(dependencies, resolved, snapshot.id);
    if (receipt) {
      if (subscriberAgentId) {
        void receipt.dispatched.catch(() =>
          dependencies.agentSubscriptions
            ?.unsubscribe({ subscriberAgentId, targetAgentId: snapshot.id })
            .catch((err) =>
              dependencies.logger.error(
                { err, agentId: snapshot.id },
                "Failed to remove rejected agent subscription",
              ),
            ),
        );
      }
      const heldNotice = receipt.status === "queued" ? receipt.heldNotice : undefined;
      return {
        liveSnapshot: snapshot,
        initialPromptStarted:
          receipt.status === "dispatched" && receipt.disposition === "turn_started",
        initialPromptHeld: heldNotice !== undefined,
        heldNotice,
        initialPromptError: null,
      };
    }
    const sendResult = await sendInitialPrompt(dependencies, resolved, snapshot);
    return {
      liveSnapshot: sendResult.liveSnapshot,
      initialPromptStarted: sendResult.started,
      initialPromptHeld: false,
      heldNotice: undefined,
      initialPromptError: sendResult.error ?? null,
    };
  } catch (error) {
    if (subscriberAgentId) {
      await dependencies.agentSubscriptions?.unsubscribe({
        subscriberAgentId,
        targetAgentId: snapshot.id,
      });
    }
    throw error;
  }
}

function holdInitialPrompt(
  dependencies: CreateAgentCommandDependencies,
  resolved: ResolvedCreateAgent,
  id: string,
) {
  const { threadQueue } = dependencies;
  if (!threadQueue) return;
  if (resolved.source?.kind !== "agent-message") {
    threadQueue.noteUnaskedStart(id, "direct", "user");
    return;
  }
  const { agentMessages } = dependencies;
  if (
    typeof resolved.prompt !== "string" ||
    resolved.uploadedImages?.length ||
    resolved.runOptions?.outputSchema ||
    !agentMessages
  ) {
    threadQueue.noteUnaskedStart(id, "ungated", "first-prompt");
    return;
  }
  return agentMessages.enqueue(
    {
      recipientId: id,
      source: resolved.source,
      text: resolved.prompt,
      messageId: resolved.runOptions?.clientMessageId,
    },
    "first-prompt",
  );
}

async function resolveSessionCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromSessionInput,
): Promise<ResolvedCreateAgent> {
  const trimmedPrompt = input.initialPrompt?.trim();
  const builtSessionConfig = foldFeatureValues(input.config);
  const resolvedCreateConfig = await dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: builtSessionConfig.cwd,
    provider: builtSessionConfig.provider,
    requestedMode: builtSessionConfig.modeId,
    providerOptions: builtSessionConfig.providerOptions,
    parent: null,
    unattended: false,
  });
  const sessionConfig: AgentSessionConfig = {
    ...builtSessionConfig,
    modeId: resolvedCreateConfig.modeId,
    providerOptions: resolvedCreateConfig.providerOptions,
  };
  const { prompt, uploadedImages } =
    input.resolvedPrompt ??
    (await resolveAgentPrompt({
      paseoHome: dependencies.paseoHome,
      text: trimmedPrompt ?? "",
      images: input.images,
      attachments: input.attachments,
      logger: dependencies.logger,
    }));
  const hasPromptContent = Array.isArray(prompt) ? prompt.length > 0 : prompt.length > 0;
  // The first message is recorded under its id, with its images. Clients that send none (the
  // CLI, plugins) get one here, as the app's own sends already carry one.
  const clientMessageId = resolveClientMessageId(input.clientMessageId);
  const runOptions: AgentRunOptions = {
    ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
    clientMessageId,
  };
  const workspaceId = input.workspaceId;

  return {
    config: sessionConfig,
    createOptions: {
      approveProjectResources: true,
      labels: input.labels,
      metadata: input.metadata,
      initialPrompt: trimmedPrompt,
      env: input.env,
      initialTitle: input.provisionalTitle,
      // Paseo never persists an internal agent, so nothing could resume its
      // provider session either. Same as the daemon's own ephemeral helpers.
      ...(sessionConfig.internal ? { persistSession: false } : {}),
      workspaceId: requireResolvedWorkspaceId(workspaceId),
      background: input.background,
      caller: input.caller,
    },
    prompt: hasPromptContent ? prompt : undefined,
    ...(uploadedImages.length > 0 ? { uploadedImages } : {}),
    source: input.source,
    ...(input.author ? { author: input.author } : {}),
    caller: input.caller,
    runOptions,
    // Registration commits creation. First-turn failures belong to the created agent.
    promptFailure: "return-error",
    promptLogger: dependencies.logger.child({ clientMessageId }),
  };
}

async function resolveMcpCreateAgent(
  dependencies: CreateAgentCommandDependencies,
  input: CreateAgentFromMcpInput,
): Promise<ResolvedCreateAgent> {
  const resolvedProviderModel = resolveProviderModel(input.provider);
  const provider = resolvedProviderModel.provider;
  const parentAgent = input.callerAgentId
    ? requireParentAgent(dependencies.agentManager, input.callerAgentId)
    : null;
  const cwd = resolveMcpInitialCwd(input, parentAgent);
  const workspaceIntent = {
    background: inheritWorkspaceBackground(input.background, parentAgent),
    callerWorkspaceId: parentAgent?.workspaceId,
  };
  const { resolvedCwd, createdWorkspaceId, createdWorktree } = await resolveMcpCwd({
    dependencies,
    cwd,
    worktree: input.worktree,
    initialPrompt: input.initialPrompt ?? "",
    workspaceIntent,
  });
  if (createdWorktree) input.onWorktreeCreated?.(createdWorktree);
  const resolvedCreateConfig = await resolveMcpProviderCreateConfig({
    dependencies,
    input,
    provider,
    resolvedCwd,
    parentAgent,
  });
  // Nothing below may write once the caller has cancelled: workspace minting and agent creation.
  input.signal?.throwIfAborted();
  const explicitWorkspaceId =
    createdWorkspaceId ?? input.workspaceId ?? (await input.createWorkspace?.(input.signal));
  const intent = await resolveCreateAgentIntent({
    explicitWorkspaceId,
    caller: parentAgent
      ? { id: parentAgent.id, cwd: parentAgent.cwd, workspaceId: parentAgent.workspaceId }
      : null,
    labels: input.labels,
    childAgentDefaultLabels: input.callerContext?.childAgentDefaultLabels,
    detached: input.detached ?? false,
    resolveWorkspace: async (workspaceId) => ({ workspaceId, cwd: resolvedCwd }),
    createWorkspace: async () => ({
      workspaceId: requireResolvedWorkspaceId(
        await ensureWorkspaceForMcpCreate(dependencies, resolvedCwd, input.initialPrompt ?? "", {
          ...workspaceIntent,
          signal: input.signal,
        }),
      ),
      cwd: resolvedCwd,
    }),
  });

  const trimmedPrompt = input.initialPrompt?.trim() ?? "";
  return {
    config: buildMcpSessionConfig({
      input,
      resolvedProviderModel,
      provider,
      resolvedCwd: intent.cwd,
      trimmedPrompt,
      resolvedMode: resolvedCreateConfig.modeId,
      resolvedProviderOptions: resolvedCreateConfig.providerOptions,
    }),
    createOptions: {
      ...(Object.keys(intent.labels).length > 0 ? { labels: intent.labels } : {}),
      workspaceId: intent.workspaceId,
      owner: input.owner,
      background: inheritAgentBackground(input.background, parentAgent),
      env: input.env,
      caller: input.caller,
    },
    prompt: trimmedPrompt ? trimmedPrompt : undefined,
    source: input.callerAgentId
      ? { kind: "agent-message", agentId: input.callerAgentId }
      : undefined,
    caller: input.caller,
    createdWorktree,
    promptFailure: input.promptFailure ?? "log",
  };
}

function resolveMcpInitialCwd(
  input: CreateAgentFromMcpInput,
  parentAgent: ManagedAgent | null,
): string {
  if (!parentAgent) {
    return expandUserPath(input.cwd ?? process.cwd());
  }
  return resolveChildAgentCwd({
    parentCwd: parentAgent.cwd,
    requestedCwd: input.cwd,
    lockedCwd: input.callerContext?.lockedCwd,
    allowCustomCwd: input.callerContext?.allowCustomCwd ?? true,
  });
}

async function resolveMcpProviderCreateConfig(params: {
  dependencies: CreateAgentCommandDependencies;
  input: CreateAgentFromMcpInput;
  provider: string;
  resolvedCwd: string;
  parentAgent: ManagedAgent | null;
}): Promise<{ modeId?: string; providerOptions?: ProviderOptions }> {
  const passthroughConfig = params.input.config;
  return params.dependencies.providerSnapshotManager.resolveCreateConfig({
    cwd: params.resolvedCwd,
    provider: params.provider,
    requestedMode: params.input.mode ?? passthroughConfig?.modeId,
    providerOptions: mergeMcpProviderOptions(params.input),
    parent: params.parentAgent,
    unattended: params.input.unattended ?? false,
    signal: params.input.signal,
  });
}

function mergeMcpProviderOptions(input: CreateAgentFromMcpInput): ProviderOptions | undefined {
  if (!input.providerOptions) return input.config?.providerOptions;
  return { ...input.config?.providerOptions, ...input.providerOptions };
}

function buildMcpSessionConfig(params: {
  input: CreateAgentFromMcpInput;
  resolvedProviderModel: ResolvedProviderModel;
  provider: string;
  resolvedCwd: string;
  trimmedPrompt: string;
  resolvedMode?: string;
  resolvedProviderOptions?: ProviderOptions;
}): AgentSessionConfig {
  const passthroughConfig = params.input.config;
  const { provisionalTitle } = resolveCreateAgentTitles({
    configTitle: passthroughConfig?.title ?? params.input.title,
    initialPrompt: params.trimmedPrompt,
  });
  const providerOptions = params.resolvedProviderOptions ?? mergeMcpProviderOptions(params.input);
  const config: AgentSessionConfig = {
    ...passthroughConfig,
    provider: params.provider,
    cwd: params.resolvedCwd,
    modeId: params.resolvedMode ?? passthroughConfig?.modeId,
    model: params.resolvedProviderModel.model ?? passthroughConfig?.model,
    thinkingOptionId: params.input.thinking ?? passthroughConfig?.thinkingOptionId,
    internal: params.input.internal ?? passthroughConfig?.internal,
  };
  if (provisionalTitle) {
    config.title = provisionalTitle;
  }
  if (providerOptions) {
    config.providerOptions = providerOptions;
  }
  return config;
}

async function ensureWorkspaceForMcpCreate(
  dependencies: CreateAgentCommandDependencies,
  cwd: string,
  initialPrompt: string,
  workspaceIntent: McpWorkspaceIntent & { signal?: AbortSignal },
): Promise<string | undefined> {
  if (!dependencies.ensureWorkspaceForCreate) {
    return undefined;
  }
  return dependencies.ensureWorkspaceForCreate(cwd, { prompt: initialPrompt }, workspaceIntent);
}

async function sendInitialPrompt(
  dependencies: CreateAgentCommandDependencies,
  resolved: ResolvedCreateAgent,
  snapshot: ManagedAgent,
): Promise<{ started: boolean; liveSnapshot: ManagedAgent; error?: unknown }> {
  try {
    const prompt = resolved.prompt;
    if (prompt === undefined) {
      return { started: false, liveSnapshot: snapshot };
    }
    const liveSnapshot = await startCreatedAgentInitialPrompt({
      agentStorage: dependencies.agentStorage,
      agentManager: dependencies.agentManager,
      agentId: snapshot.id,
      snapshot,
      prompt,
      ...(resolved.uploadedImages ? { uploadedImages: resolved.uploadedImages } : {}),
      source: resolved.source,
      author: resolved.author,
      caller: resolved.caller,
      runOptions: resolved.runOptions,
      logger: resolved.promptLogger ?? dependencies.logger,
    });
    if (dependencies.threadQueue && dependencies.agentManager.hasInFlightRun(snapshot.id)) {
      dependencies.threadQueue.noteAgentState(snapshot.id, {
        working: true,
        awaitingPermission: dependencies.agentManager.hasPendingPermissions(snapshot.id),
      });
    }
    return { started: true, liveSnapshot };
  } catch (error) {
    if (resolved.promptFailure === "throw") {
      throw error;
    }
    if (resolved.promptFailure === "return-error") {
      return {
        started: false,
        liveSnapshot: dependencies.agentManager.getAgent(snapshot.id) ?? snapshot,
        error,
      };
    }
    dependencies.logger.error({ err: error, agentId: snapshot.id }, "Failed to run initial prompt");
    return { started: false, liveSnapshot: snapshot };
  }
}

function requireParentAgent(agentManager: AgentManager, parentAgentId: string): ManagedAgent {
  const parentAgent = agentManager.getAgent(parentAgentId);
  if (!parentAgent) {
    throw new Error(`Parent agent ${parentAgentId} not found`);
  }
  return parentAgent;
}

function resolveChildAgentCwd(params: {
  parentCwd: string;
  requestedCwd?: string;
  lockedCwd?: string;
  allowCustomCwd: boolean;
}): string {
  const lockedCwd = params.lockedCwd?.trim();
  if (lockedCwd) {
    return expandUserPath(lockedCwd);
  }

  const requestedCwd = params.requestedCwd?.trim();
  if (!requestedCwd || !params.allowCustomCwd) {
    return params.parentCwd;
  }

  return resolvePathFromBase(params.parentCwd, requestedCwd);
}

interface CreateMcpWorktreeOptions {
  input: CreatePaseoWorktreeInput;
  createPaseoWorktree: CreatePaseoWorktreeWorkflowFn | undefined;
}

async function createMcpWorktree(
  options: CreateMcpWorktreeOptions,
): Promise<CreatePaseoWorktreeWorkflowResult> {
  try {
    if (!options.createPaseoWorktree) {
      throw new Error("Paseo worktree service is not configured");
    }
    return await options.createPaseoWorktree(options.input);
  } catch (error) {
    throw toWorktreeRequestError(error);
  }
}

async function resolveMcpCwd(params: {
  dependencies: CreateAgentCommandDependencies;
  cwd: string;
  initialPrompt: string;
  workspaceIntent: McpWorkspaceIntent;
  worktree: CreateAgentFromMcpInput["worktree"];
}): Promise<{
  resolvedCwd: string;
  createdWorkspaceId?: string;
  createdWorktree?: CreatePaseoWorktreeWorkflowResult;
}> {
  const { dependencies, worktree } = params;
  if (!worktree) {
    return { resolvedCwd: params.cwd };
  }
  const shouldCreateWorktree = Boolean(
    worktree.worktreeName || worktree.refName || worktree.action || worktree.githubPrNumber,
  );
  if (!shouldCreateWorktree) {
    return { resolvedCwd: params.cwd };
  }
  if (
    worktree.worktreeName &&
    !worktree.baseBranch &&
    !worktree.refName &&
    !worktree.action &&
    worktree.githubPrNumber === undefined
  ) {
    throw new Error("baseBranch is required when creating a worktree");
  }
  const createdWorktree = await createMcpWorktree({
    input: {
      cwd: params.cwd,
      ...params.workspaceIntent,
      worktreeSlug: worktree.worktreeName,
      branchName: worktree.branchName,
      refName: worktree.refName,
      baseBranch: worktree.baseBranch,
      action: worktree.action,
      githubPrNumber: worktree.githubPrNumber,
      firstAgentContext: { prompt: params.initialPrompt },

      paseoHome: dependencies.paseoHome,
      worktreesRoot: dependencies.worktreesRoot,
    },
    createPaseoWorktree: dependencies.createPaseoWorktree,
  });
  return {
    resolvedCwd: createdWorktree.workspace.cwd,
    createdWorkspaceId: createdWorktree.workspace.workspaceId,
    createdWorktree,
  };
}

function requireAgentSubscriptions(
  dependencies: CreateAgentCommandDependencies,
): AgentSubscriptions {
  if (!dependencies.agentSubscriptions) throw new Error("Agent subscriptions are not configured");
  return dependencies.agentSubscriptions;
}
