import { randomUUID } from "node:crypto";
import {
  parseModelRef,
  resolveAgentConfig,
  resolveDefaultModelForAgent,
} from "openclaw/plugin-sdk/agent-runtime";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import {
  convertPcmToMulaw8k,
  mulawToPcm,
  resamplePcm,
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceBridge,
  type RealtimeVoiceBridgeCreateRequest,
  type RealtimeVoiceProviderPlugin,
} from "openclaw/plugin-sdk/realtime-voice";
import { createRealtimeVoiceAudioQueue } from "openclaw/plugin-sdk/realtime-voice-audio-queue";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { CodexRealtimeBridge, type CodexNativeSession } from "./realtime-bridge.js";

function resolveBoundModelRef(params: {
  cfg: NonNullable<RealtimeVoiceBridgeCreateRequest["cfg"]>;
  agentId: string;
  providerOverride?: unknown;
  modelOverride?: unknown;
}): { provider: string; model: string } {
  const configured = resolveDefaultModelForAgent({ cfg: params.cfg, agentId: params.agentId });
  const modelOverride = normalizeOptionalString(params.modelOverride);
  if (!modelOverride) {
    return configured;
  }
  const providerOverride = normalizeOptionalString(params.providerOverride);
  if (providerOverride) {
    const prefix = `${providerOverride.toLowerCase()}/`;
    return {
      provider: providerOverride,
      model: modelOverride.toLowerCase().startsWith(prefix)
        ? modelOverride.slice(providerOverride.length + 1)
        : modelOverride,
    };
  }
  return parseModelRef(modelOverride, configured.provider) ?? configured;
}

export function resolveCodexRealtimeConfig(
  rawConfig: Record<string, unknown>,
): Record<string, unknown> {
  const version = normalizeOptionalString(rawConfig.version);
  if (version && version !== "v3") {
    throw new Error('Codex realtime supports only version "v3"');
  }
  if (rawConfig.apiKey !== undefined) {
    throw new Error(
      "Codex realtime V3 uses the Codex app-server subscription; apiKey is unsupported",
    );
  }
  return {
    ...rawConfig,
    version: "v3",
    voice: normalizeOptionalString(rawConfig.voice) ?? "arbor",
  };
}

async function runBoundCodexRealtimeSession(params: {
  runtime: PluginRuntime;
  request: RealtimeVoiceBridgeCreateRequest;
  abortSignal: AbortSignal;
  onBridgeReady: (bridge: RealtimeVoiceBridge) => void;
}): Promise<unknown> {
  const cfg = params.request.cfg;
  if (!cfg) {
    throw new Error("Codex realtime requires OpenClaw configuration");
  }
  const agentId = params.request.agentId?.trim() || "main";
  const sessionKey = params.request.sessionKey?.trim() || `agent:${agentId}:main`;
  const storePath = params.runtime.agent.session.resolveStorePath(cfg.session?.store, { agentId });
  return params.runtime.agent.session.runWithWorkAdmission(
    { storePath, sessionKey, signal: params.abortSignal },
    async (abortSignal) => {
      let sessionEntry = params.runtime.agent.session.getSessionEntry({
        storePath,
        sessionKey,
        readConsistency: "latest",
      });
      if (!sessionEntry) {
        const now = Date.now();
        const sessionId = randomUUID();
        sessionEntry =
          (await params.runtime.agent.session.patchSessionEntry({
            storePath,
            sessionKey,
            fallbackEntry: { sessionId, updatedAt: now },
            update: (entry) => entry,
          })) ?? undefined;
      }
      const sessionId = sessionEntry?.sessionId?.trim();
      if (!sessionEntry || !sessionId) {
        throw new Error(`OpenClaw session "${sessionKey}" has no session id`);
      }
      const modelRef = resolveBoundModelRef({
        cfg,
        agentId,
        providerOverride: sessionEntry.providerOverride,
        modelOverride: sessionEntry.modelOverride,
      });
      const workspaceDir =
        normalizeOptionalString(sessionEntry.spawnedCwd) ??
        params.runtime.agent.resolveAgentWorkspaceDir(cfg, agentId);
      const delivery =
        sessionEntry.delivery?.kind === "external" ? sessionEntry.delivery.context : undefined;
      const placement = sessionEntry as typeof sessionEntry & {
        sessionRoot?: string;
        permissionMode?: unknown;
      };
      const agentConfig = resolveAgentConfig(cfg, agentId);
      const runParams = {
        sessionId,
        sessionKey,
        sessionTarget: { agentId, sessionId, sessionKey, storePath },
        sandboxSessionKey: sessionKey,
        sessionRoot: placement.sessionRoot,
        permissionMode: placement.permissionMode,
        agentId,
        messageProvider: delivery?.channel ?? "voice",
        messageChannel: delivery?.channel,
        agentAccountId: delivery?.accountId,
        messageTo: delivery?.to,
        messageThreadId: delivery?.threadId,
        workspaceDir,
        cwd: workspaceDir,
        agentDir: params.runtime.agent.resolveAgentDir(cfg, agentId),
        config: cfg,
        prompt: "",
        provider: modelRef.provider,
        model: modelRef.model,
        modelSelectionLocked: sessionEntry.modelSelectionLocked === true,
        agentHarnessRuntimeOverride: "codex",
        verboseLevel: (sessionEntry.verboseLevel ?? agentConfig?.verboseDefault) as
          | "off"
          | "on"
          | "full"
          | undefined,
        toolProgressDetail: cfg.agents?.defaults?.toolProgressDetail,
        suppressNextUserMessagePersistence: true,
        suppressTranscriptOnlyAssistantPersistence: true,
        allowEmptyAssistantReplyAsSilent: true,
        terminalReplyExpectation: "optional",
        silentExpected: true,
        timeoutMs: params.runtime.agent.resolveAgentTimeoutMs({ cfg }),
        runId: `codex-realtime:${randomUUID()}`,
        abortSignal,
        onAgentEvent: params.request.onAgentEvent,
        nativeRealtimeSession: {
          run: async (session: CodexNativeSession) => {
            const bridge = new CodexRealtimeBridge(session, params.request, session.signal);
            const unsubscribe = session.onNotification((notification) =>
              bridge.handleNotification(notification),
            );
            const onAbort = () => bridge.close();
            session.signal.addEventListener("abort", onAbort, { once: true });
            params.onBridgeReady(bridge);
            try {
              await bridge.completion.promise;
              const failure = bridge.getFailure();
              if (failure) {
                throw failure;
              }
            } finally {
              session.signal.removeEventListener("abort", onAbort);
              unsubscribe();
              bridge.close();
            }
          },
        },
      } as Parameters<typeof params.runtime.agent.runEmbeddedAgent>[0] & {
        nativeRealtimeSession: {
          run: (session: CodexNativeSession) => Promise<void>;
        };
      };
      return params.runtime.agent.runEmbeddedAgent(runParams);
    },
  );
}

class CodexBoundRealtimeVoiceBridge implements RealtimeVoiceBridge {
  readonly handlesInputAudioBargeIn = true;
  readonly supportsToolResultContinuation = false;
  readonly supportsToolResultSuppression = false;
  private readonly abortController = new AbortController();
  private readonly audioFormat;
  private readonly requestForCodex: RealtimeVoiceBridgeCreateRequest;
  private readonly pendingAudio = createRealtimeVoiceAudioQueue("reject-newest");
  private inner?: RealtimeVoiceBridge;
  private run?: Promise<unknown>;
  private acceptsAudio = false;
  private closed = false;

  constructor(
    private readonly runtime: PluginRuntime,
    request: RealtimeVoiceBridgeCreateRequest,
  ) {
    this.audioFormat = request.audioFormat ?? REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ;
    this.requestForCodex = {
      ...request,
      providerConfig: resolveCodexRealtimeConfig(request.providerConfig),
      audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
      onAudio: (audio) =>
        request.onAudio(
          this.audioFormat.encoding === "g711_ulaw"
            ? convertPcmToMulaw8k(audio, REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ.sampleRateHz)
            : audio,
        ),
    };
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error("Codex realtime bridge is closed");
    }
    if (this.inner) {
      await this.inner.connect();
      this.enableAudio();
      return;
    }
    const bridgeReady = createDeferred<RealtimeVoiceBridge>();
    let bridgePublished = false;
    this.run = runBoundCodexRealtimeSession({
      runtime: this.runtime,
      request: this.requestForCodex,
      abortSignal: this.abortController.signal,
      onBridgeReady: (bridge) => {
        bridgePublished = true;
        bridgeReady.resolve(bridge);
      },
    })
      .then((result) => {
        if (!bridgePublished) {
          throw new Error("Codex realtime session ended before publishing its bridge");
        }
        return result;
      })
      .catch((error: unknown) => {
        const normalized = error instanceof Error ? error : new Error(formatErrorMessage(error));
        this.acceptsAudio = false;
        this.pendingAudio.clear();
        bridgeReady.reject(normalized);
        if (!this.closed && !this.inner) {
          this.requestForCodex.onError?.(normalized);
          this.requestForCodex.onClose?.("error");
        }
        throw normalized;
      });
    void this.run.catch(() => undefined);
    const inner = await bridgeReady.promise;
    this.inner = inner;
    if (this.closed) {
      inner.close();
      return;
    }
    try {
      await inner.connect();
      this.enableAudio();
    } catch (error) {
      this.acceptsAudio = false;
      this.pendingAudio.clear();
      this.abortController.abort(error);
      await this.run.catch(() => undefined);
      throw error;
    }
  }

  sendAudio(audio: Buffer): void {
    const pcm = this.audioFormat.encoding === "g711_ulaw" ? mulawToPcm(audio) : audio;
    const converted = resamplePcm(
      pcm,
      this.audioFormat.sampleRateHz,
      REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ.sampleRateHz,
    );
    if (!this.acceptsAudio || !this.inner) {
      if (!this.closed) {
        this.pendingAudio.enqueue(converted);
      }
      return;
    }
    this.inner.sendAudio(converted);
  }

  setMediaTimestamp(ts: number): void {
    this.inner?.setMediaTimestamp(ts);
  }

  sendUserMessage(text: string): void {
    this.inner?.sendUserMessage?.(text);
  }

  triggerGreeting(instructions?: string): void {
    this.inner?.triggerGreeting?.(instructions);
  }

  handleBargeIn(): void {}

  submitToolResult(): never {
    throw new Error("Codex realtime executes OpenClaw tools natively");
  }

  acknowledgeMark(markName?: string): void {
    this.inner?.acknowledgeMark(markName);
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.acceptsAudio = false;
    this.pendingAudio.clear();
    if (this.inner) {
      this.inner.close();
    } else {
      this.abortController.abort();
    }
  }

  isConnected(): boolean {
    return !this.closed && (this.inner?.isConnected() ?? false);
  }

  private enableAudio(): void {
    if (!this.inner || this.closed) {
      this.pendingAudio.clear();
      throw new Error("Codex realtime bridge closed during startup");
    }
    while (true) {
      const audio = this.pendingAudio.dequeue();
      if (!audio) {
        this.acceptsAudio = true;
        return;
      }
      this.inner.sendAudio(audio);
    }
  }
}

export function buildCodexRealtimeVoiceProvider(options: {
  runtime: PluginRuntime;
}): RealtimeVoiceProviderPlugin {
  return {
    id: "codex",
    label: "Codex Realtime",
    autoSelectOrder: 100,
    capabilities: {
      transports: ["gateway-relay"],
      brain: "codex-realtime",
      handlesAgentConsult: true,
      inputAudioFormats: [
        REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
        REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
      ],
      outputAudioFormats: [
        REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
        REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
      ],
      supportsBargeIn: true,
      handlesInputAudioBargeIn: true,
    },
    resolveConfig: ({ rawConfig }) => resolveCodexRealtimeConfig(rawConfig),
    isConfigured: () => true,
    createBridge: (request) => new CodexBoundRealtimeVoiceBridge(options.runtime, request),
  };
}

export default definePluginEntry({
  id: "codex-voice",
  name: "Codex Realtime Voice",
  description: "Codex Realtime V3 voice provider backed by the Codex app-server runtime.",
  register(api) {
    if (
      typeof api.registerRealtimeVoiceProvider !== "function" ||
      typeof api.runtime.agent.runEmbeddedAgent !== "function"
    ) {
      throw new Error("openclaw-codex-voice requires the provider-native voice host contract");
    }
    api.registerRealtimeVoiceProvider(buildCodexRealtimeVoiceProvider({ runtime: api.runtime }));
  },
});
