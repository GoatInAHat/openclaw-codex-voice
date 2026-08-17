import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
} from "openclaw/plugin-sdk/realtime-voice";

const host = vi.hoisted(() => ({
  convertPcmToMulaw8k: vi.fn((audio: Buffer) => Buffer.concat([Buffer.from([0xaa]), audio])),
  mulawToPcm: vi.fn((audio: Buffer) => Buffer.concat([Buffer.from([0xbb]), audio])),
  resamplePcm: vi.fn((audio: Buffer) => Buffer.from(audio)),
  latestInner: undefined as
    | {
        sentAudio: Buffer[];
        connect: ReturnType<typeof vi.fn>;
        close: ReturnType<typeof vi.fn>;
      }
    | undefined,
}));

vi.mock("openclaw/plugin-sdk/agent-runtime", () => ({
  parseModelRef: vi.fn((model: string, provider: string) => ({ provider, model })),
  resolveAgentConfig: vi.fn(() => ({ verboseDefault: "on" })),
  resolveDefaultModelForAgent: vi.fn(() => ({ provider: "openai", model: "gpt-5.6-sol" })),
}));

vi.mock("openclaw/plugin-sdk/error-runtime", () => ({
  formatErrorMessage: (error: unknown) => String(error),
}));

vi.mock("openclaw/plugin-sdk/extension-shared", () => ({
  createDeferred: <T>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    return { promise, resolve, reject };
  },
}));

vi.mock("openclaw/plugin-sdk/plugin-entry", () => ({
  definePluginEntry: <T>(definition: T) => definition,
}));

vi.mock("openclaw/plugin-sdk/realtime-voice", () => ({
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ: {
    encoding: "g711_ulaw",
    sampleRateHz: 8000,
    channels: 1,
  },
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ: {
    encoding: "pcm16",
    sampleRateHz: 24000,
    channels: 1,
  },
  convertPcmToMulaw8k: host.convertPcmToMulaw8k,
  mulawToPcm: host.mulawToPcm,
  resamplePcm: host.resamplePcm,
}));

vi.mock("openclaw/plugin-sdk/realtime-voice-audio-queue", () => ({
  createRealtimeVoiceAudioQueue: () => {
    const chunks: Buffer[] = [];
    return {
      clear: () => chunks.splice(0),
      dequeue: () => chunks.shift(),
      drain: () => chunks.splice(0),
      enqueue: (audio: Buffer) => {
        chunks.push(Buffer.from(audio));
        return true;
      },
    };
  },
}));

vi.mock("openclaw/plugin-sdk/string-coerce-runtime", () => ({
  normalizeOptionalString: (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined,
}));

vi.mock("../src/realtime-bridge.js", () => ({
  CodexRealtimeBridge: class {
    readonly handlesInputAudioBargeIn = true;
    readonly supportsToolResultContinuation = false;
    readonly supportsToolResultSuppression = false;
    readonly sentAudio: Buffer[] = [];
    readonly connect = vi.fn(async () => undefined);
    readonly close = vi.fn(() => this.resolveCompletion("completed"));
    private resolveCompletion!: (reason: "completed" | "error") => void;
    readonly completion = {
      promise: new Promise<"completed" | "error">((resolve) => {
        this.resolveCompletion = resolve;
      }),
    };

    constructor() {
      host.latestInner = this;
    }

    sendAudio(audio: Buffer) {
      this.sentAudio.push(Buffer.from(audio));
    }

    setMediaTimestamp() {}
    sendUserMessage() {}
    triggerGreeting() {}
    handleBargeIn() {}
    acknowledgeMark() {}
    submitToolResult() {}
    isConnected() {
      return true;
    }
    handleNotification() {}
    getFailure() {
      return undefined;
    }
  },
}));

import plugin, {
  buildCodexRealtimeVoiceProvider,
  resolveCodexRealtimeConfig,
} from "../src/index.js";

function createRequest(
  overrides: Partial<RealtimeVoiceBridgeCreateRequest> = {},
): RealtimeVoiceBridgeCreateRequest {
  return {
    cfg: { agents: { defaults: {} } },
    agentId: "main",
    sessionKey: "agent:main:voice:test",
    providerConfig: {},
    onAudio: vi.fn(),
    onClearAudio: vi.fn(),
    ...overrides,
  } as RealtimeVoiceBridgeCreateRequest;
}

function createRuntime(params: {
  runEmbeddedAgent: ReturnType<typeof vi.fn>;
  runWithWorkAdmission?: ReturnType<typeof vi.fn>;
  sessionEntry?: Record<string, unknown> | null;
}): PluginRuntime {
  const runWithWorkAdmission =
    params.runWithWorkAdmission ??
    vi.fn(async (_options: unknown, run: (signal: AbortSignal) => Promise<unknown>) =>
      run(new AbortController().signal),
    );
  return {
    agent: {
      resolveAgentDir: vi.fn(() => "/agent"),
      resolveAgentWorkspaceDir: vi.fn(() => "/workspace"),
      resolveAgentTimeoutMs: vi.fn(() => 60_000),
      runEmbeddedAgent: params.runEmbeddedAgent,
      session: {
        resolveStorePath: vi.fn(() => "/sessions.json"),
        getSessionEntry: vi.fn(() =>
          params.sessionEntry === undefined
            ? {
                sessionId: "session-1",
                delivery: {
                  kind: "external",
                  context: { channel: "discord", accountId: "bot", to: "channel:test" },
                },
              }
            : (params.sessionEntry ?? undefined),
        ),
        patchSessionEntry: vi.fn(
          async ({
            fallbackEntry,
            update,
          }: {
            fallbackEntry: Record<string, unknown>;
            update: (entry: Record<string, unknown>) => Record<string, unknown> | null;
          }) => update(fallbackEntry),
        ),
        runWithWorkAdmission,
      },
    },
  } as unknown as PluginRuntime;
}

beforeEach(() => {
  vi.clearAllMocks();
  host.latestInner = undefined;
});

describe("configuration", () => {
  it("pins Codex subscription voice to realtime V3 and Arbor", () => {
    expect(resolveCodexRealtimeConfig({})).toEqual({ version: "v3", voice: "arbor" });
    expect(() => resolveCodexRealtimeConfig({ version: "v2" })).toThrow(
      'supports only version "v3"',
    );
    expect(() => resolveCodexRealtimeConfig({ apiKey: "not-allowed" })).toThrow(
      "apiKey is unsupported",
    );
  });

  it("registers one provider-native Codex voice provider", () => {
    const registerRealtimeVoiceProvider = vi.fn();
    const runtime = createRuntime({ runEmbeddedAgent: vi.fn() });
    plugin.register({ registerRealtimeVoiceProvider, runtime } as never);
    expect(registerRealtimeVoiceProvider).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "codex",
        capabilities: expect.objectContaining({ brain: "codex-realtime" }),
      }),
    );
    expect(() => plugin.register({ runtime: { agent: {} } } as never)).toThrow(
      "requires the provider-native voice host contract",
    );
  });
});

describe("bound realtime bridge", () => {
  it("uses the existing session and Codex harness, then drains preconnect audio", async () => {
    let capturedRun: Record<string, unknown> | undefined;
    const runEmbeddedAgent = vi.fn(async (run: Record<string, unknown>) => {
      capturedRun = run;
      const nativeSession = run.nativeRealtimeSession as {
        run(session: unknown): Promise<void>;
      };
      await nativeSession.run({
        runtime: "codex-app-server",
        threadId: "thread-1",
        signal: new AbortController().signal,
        request: vi.fn(),
        onNotification: vi.fn(() => () => undefined),
      });
      return {};
    });
    const runtime = createRuntime({ runEmbeddedAgent });
    const bridge = buildCodexRealtimeVoiceProvider({ runtime }).createBridge(createRequest());

    bridge.sendAudio(Buffer.from([1, 2]));
    await bridge.connect();

    expect(runtime.agent.session.runWithWorkAdmission).toHaveBeenCalledWith(
      expect.objectContaining({
        storePath: "/sessions.json",
        sessionKey: "agent:main:voice:test",
        signal: expect.any(AbortSignal),
      }),
      expect.any(Function),
    );
    expect(capturedRun).toMatchObject({
      sessionId: "session-1",
      sessionKey: "agent:main:voice:test",
      agentHarnessRuntimeOverride: "codex",
      messageProvider: "discord",
      messageTo: "channel:test",
      prompt: "",
      nativeRealtimeSession: expect.any(Object),
    });
    expect(host.latestInner?.sentAudio).toEqual([Buffer.from([0xbb, 1, 2])]);
    bridge.close();
  });

  it("reports startup failure once before a native session is published", async () => {
    const failure = new Error("app-server startup failed");
    const runtime = createRuntime({ runEmbeddedAgent: vi.fn(async () => Promise.reject(failure)) });
    const onError = vi.fn();
    const onClose = vi.fn();
    const bridge = buildCodexRealtimeVoiceProvider({ runtime }).createBridge(
      createRequest({ onError, onClose }),
    );

    await expect(bridge.connect()).rejects.toThrow("app-server startup failed");
    expect(onError).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledWith("error");
  });

  it("creates the canonical main session when a surface has no existing key", async () => {
    let capturedRun: Record<string, unknown> | undefined;
    const runEmbeddedAgent = vi.fn(async (run: Record<string, unknown>) => {
      capturedRun = run;
      const nativeSession = run.nativeRealtimeSession as { run(session: unknown): Promise<void> };
      const operation = nativeSession.run({
        runtime: "codex-app-server",
        threadId: "thread-1",
        signal: new AbortController().signal,
        request: vi.fn(),
        onNotification: vi.fn(() => () => undefined),
      });
      host.latestInner?.close();
      await operation;
      return {};
    });
    const runtime = createRuntime({ runEmbeddedAgent, sessionEntry: null });
    const bridge = buildCodexRealtimeVoiceProvider({ runtime }).createBridge(
      createRequest({ sessionKey: undefined }),
    );

    await bridge.connect();

    expect(runtime.agent.session.patchSessionEntry).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: "agent:main:main",
        fallbackEntry: expect.objectContaining({
          sessionId: expect.any(String),
          updatedAt: expect.any(Number),
        }),
      }),
    );
    expect(capturedRun).toMatchObject({
      sessionId: expect.any(String),
      sessionKey: "agent:main:main",
    });
    bridge.close();
  });

  it("cancels queued admission without reporting a provider failure", async () => {
    const runWithWorkAdmission = vi.fn(
      async (options: { signal: AbortSignal }) =>
        new Promise<never>((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("cancelled")), {
            once: true,
          });
        }),
    );
    const onError = vi.fn();
    const onClose = vi.fn();
    const bridge = buildCodexRealtimeVoiceProvider({
      runtime: createRuntime({ runEmbeddedAgent: vi.fn(), runWithWorkAdmission }),
    }).createBridge(createRequest({ onError, onClose }));

    const connecting = bridge.connect();
    bridge.close();
    await expect(connecting).rejects.toThrow("cancelled");
    expect(onError).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});
