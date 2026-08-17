import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
  RealtimeVoiceCloseReason,
} from "openclaw/plugin-sdk/realtime-voice";
import { createRealtimeVoiceAudioQueue } from "openclaw/plugin-sdk/realtime-voice-audio-queue";
import { CodexRealtimeWebRtcAudioPeer } from "./webrtc-audio-peer.js";

type CodexAppServerNotification = { method: string; params?: unknown };

export type CodexNativeSession = {
  runtime: string;
  threadId: string;
  signal: AbortSignal;
  request: <T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ) => Promise<T>;
  onNotification: (
    listener: (notification: CodexAppServerNotification) => void | Promise<void>,
  ) => () => void;
};

const START_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const RECOVERABLE_RESET_PREFIX =
  "stream disconnected before completion: failed to read websocket message: ";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringField(value: unknown, key: string): string | undefined {
  const field = record(value)?.[key];
  return typeof field === "string" && field.trim() ? field : undefined;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export class CodexRealtimeBridge implements RealtimeVoiceBridge {
  readonly handlesInputAudioBargeIn = true;
  readonly supportsToolResultContinuation = false;
  readonly supportsToolResultSuppression = false;
  readonly completion = createDeferred<RealtimeVoiceCloseReason>();
  private connected = false;
  private closing = false;
  private terminal = false;
  private recoveryPending = false;
  private recoveryTask?: Promise<void>;
  private startRequested = false;
  private stopPromise?: Promise<void>;
  private failureTask?: Promise<void>;
  private failure?: Error;
  private answerApplied?: ReturnType<typeof createDeferred<void>>;
  private answerSettled = false;
  private peer?: CodexRealtimeWebRtcAudioPeer;
  private generation = 0;
  private readonly recoveryAudio = createRealtimeVoiceAudioQueue("reject-newest");

  constructor(
    private readonly client: CodexNativeSession,
    private readonly request: RealtimeVoiceBridgeCreateRequest,
    private readonly signal: AbortSignal,
  ) {}

  private get threadId(): string {
    return this.client.threadId;
  }

  async connect(): Promise<void> {
    if (this.terminal || this.closing) {
      throw new Error("Codex realtime session is closed");
    }
    if (this.connected) {
      return;
    }
    if (this.recoveryTask) {
      return this.recoveryTask;
    }
    if (this.recoveryPending) {
      throw new Error("Codex realtime recovery is waiting for the prior transport to close");
    }
    const generation = ++this.generation;
    try {
      const peer = await CodexRealtimeWebRtcAudioPeer.create({
        callbacks: {
          onAudio: (audio) => {
            if (this.connected && this.isCurrent(generation)) {
              this.request.onAudio(audio);
            }
          },
          onError: (error) => {
            if (this.isCurrent(generation)) {
              void this.fail(error);
            }
          },
        },
        signal: this.signal,
      });
      if (!this.isCurrent(generation)) {
        peer.close();
        throw new Error("Codex realtime session closed during media startup");
      }
      this.peer = peer;
      const offer = await peer.createOffer();
      this.answerApplied = createDeferred<void>();
      this.answerSettled = false;
      const model = stringField(this.request.providerConfig, "model");
      const voice = stringField(this.request.providerConfig, "voice");
      this.startRequested = true;
      await this.client.request(
        "thread/realtime/start",
        {
          threadId: this.threadId,
          outputModality: "audio",
          transport: { type: "webrtc", sdp: offer },
          version: "v3",
          includeStartupContext: true,
          ...(model ? { model } : {}),
          ...(voice ? { voice } : {}),
        },
        { signal: this.signal },
      );
      await withTimeout(
        this.answerApplied.promise,
        START_TIMEOUT_MS,
        `Codex realtime transport startup timed out after ${START_TIMEOUT_MS}ms`,
      );
      if (!this.isCurrent(generation)) {
        throw new Error("Codex realtime session closed during startup");
      }
      this.connected = true;
      for (const audio of this.recoveryAudio.drain()) {
        peer.sendAudio(audio);
      }
      this.request.onReady?.();
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      await this.fail(normalized).catch(() => undefined);
      throw normalized;
    }
  }

  sendAudio(audio: Buffer): void {
    if (this.terminal || this.closing || this.failureTask || audio.length === 0) {
      return;
    }
    if (this.connected) {
      this.peer?.sendAudio(audio);
    } else if (this.recoveryPending || this.recoveryTask) {
      this.recoveryAudio.enqueue(audio);
    }
  }

  sendUserMessage(text: string): void {
    const normalized = text.trim();
    if (!normalized || !this.connected || this.terminal || this.closing) {
      return;
    }
    void this.client
      .request(
        "thread/realtime/appendText",
        { threadId: this.threadId, role: "user", text: normalized },
        { signal: this.signal },
      )
      .catch((error: unknown) => this.fail(error));
  }

  triggerGreeting(instructions?: string): void {
    if (instructions?.trim()) {
      this.sendUserMessage(instructions);
    }
  }

  handleBargeIn(): void {}
  setMediaTimestamp(): void {}
  acknowledgeMark(): void {}

  submitToolResult(): never {
    throw new Error("Codex realtime executes OpenClaw tools natively");
  }

  close(): void {
    if (this.terminal || this.closing) {
      return;
    }
    this.closing = true;
    void this.stop().finally(() => this.finish("completed"));
  }

  isConnected(): boolean {
    return this.connected && !this.terminal && !this.closing;
  }

  getFailure(): Error | undefined {
    return this.failure;
  }

  handleNotification(notification: CodexAppServerNotification): void {
    if (this.terminal || this.closing || this.failureTask) {
      return;
    }
    if (stringField(notification.params, "threadId") !== this.threadId) {
      return;
    }
    switch (notification.method) {
      case "thread/realtime/started":
        this.request.onEvent?.({ direction: "server", type: "session.created" });
        return;
      case "thread/realtime/sdp": {
        const sdp = stringField(notification.params, "sdp");
        if (!sdp) {
          void this.fail(new Error("Codex realtime returned an invalid WebRTC SDP answer"));
          return;
        }
        void this.applyAnswer(sdp);
        return;
      }
      case "thread/realtime/transcript/delta": {
        const role = stringField(notification.params, "role");
        const delta = stringField(notification.params, "delta");
        if ((role === "user" || role === "assistant") && delta) {
          this.request.onTranscript?.(role, delta, false);
        }
        return;
      }
      case "thread/realtime/transcript/done": {
        const role = stringField(notification.params, "role");
        const text = stringField(notification.params, "text");
        if ((role === "user" || role === "assistant") && text) {
          this.request.onTranscript?.(role, text, true);
        }
        if (role === "assistant") {
          this.request.onEvent?.({ direction: "server", type: "response.done" });
        }
        return;
      }
      case "thread/realtime/itemAdded": {
        const item = record(record(notification.params)?.item);
        const type = stringField(item, "type");
        if (type === "input_audio_buffer.speech_started") {
          this.request.onClearAudio("barge-in");
        }
        if (type) {
          this.request.onEvent?.({ direction: "server", type });
        }
        return;
      }
      case "thread/realtime/error":
        this.handleRealtimeError(
          new Error(stringField(notification.params, "message") ?? "Codex realtime session failed"),
        );
        return;
      case "thread/realtime/closed": {
        const reason = stringField(notification.params, "reason");
        if (this.recoveryPending && reason === "error") {
          this.recoveryPending = false;
          this.beginRecovery();
          return;
        }
        this.recoveryPending = false;
        if (reason === "transport_closed" && this.connected) {
          this.connected = false;
          this.recoveryAudio.clear();
          this.retirePeer();
          this.request.onEvent?.({
            direction: "client",
            type: "session.continuity.reset",
            detail: "codex-transport-recovery",
          });
          this.beginRecovery();
        } else if (reason === "error" || reason === "transport_closed") {
          void this.fail(new Error("Codex realtime transport closed unexpectedly"));
        } else {
          this.finish("completed");
        }
      }
    }
  }

  private handleRealtimeError(error: Error): void {
    const recoverable = error.message.startsWith(RECOVERABLE_RESET_PREFIX);
    if (this.recoveryPending && recoverable) {
      return;
    }
    if (!this.connected || !recoverable) {
      void this.fail(error);
      return;
    }
    this.recoveryPending = true;
    this.connected = false;
    this.recoveryAudio.clear();
    this.retirePeer();
    this.request.onEvent?.({
      direction: "client",
      type: "session.continuity.reset",
      detail: "codex-transport-recovery",
    });
  }

  private beginRecovery(): void {
    if (this.recoveryTask || this.terminal || this.closing) {
      return;
    }
    this.resetTransport();
    const recovery = this.connect()
      .catch(() => undefined)
      .finally(() => {
        if (this.recoveryTask === recovery) {
          this.recoveryTask = undefined;
        }
      });
    this.recoveryTask = recovery;
  }

  private resetTransport(): void {
    this.retirePeer();
    this.answerApplied = undefined;
    this.answerSettled = false;
    this.startRequested = false;
    this.stopPromise = undefined;
  }

  private retirePeer(): void {
    this.generation += 1;
    this.peer?.close();
    this.peer = undefined;
  }

  private isCurrent(generation: number): boolean {
    return this.generation === generation && !this.terminal && !this.closing;
  }

  private async applyAnswer(sdp: string): Promise<void> {
    const deferred = this.answerApplied;
    const peer = this.peer;
    if (!deferred || !peer || this.answerSettled) {
      return;
    }
    try {
      await peer.applyAnswer(sdp);
      this.answerSettled = true;
      deferred.resolve();
    } catch (error) {
      this.answerSettled = true;
      deferred.reject(error);
      void this.fail(error);
    }
  }

  private stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    if (!this.startRequested) {
      return Promise.resolve();
    }
    this.stopPromise = this.client
      .request(
        "thread/realtime/stop",
        { threadId: this.threadId },
        { signal: this.signal, timeoutMs: STOP_TIMEOUT_MS },
      )
      .then(() => undefined)
      .catch(() => undefined);
    return this.stopPromise;
  }

  private fail(error: unknown): Promise<void> {
    if (this.failureTask) {
      return this.failureTask;
    }
    if (this.terminal || this.closing) {
      return Promise.resolve();
    }
    const normalized = error instanceof Error ? error : new Error(String(error));
    this.failure = normalized;
    this.connected = false;
    this.failureTask = this.stop().finally(() => {
      try {
        this.request.onError?.(normalized);
      } finally {
        this.finish("error");
      }
    });
    return this.failureTask;
  }

  private finish(reason: RealtimeVoiceCloseReason): void {
    if (this.terminal) {
      return;
    }
    this.terminal = true;
    this.connected = false;
    this.recoveryAudio.clear();
    this.answerSettled = true;
    this.answerApplied?.reject(new Error("Codex realtime session closed during startup"));
    this.retirePeer();
    try {
      this.request.onClose?.(reason);
    } finally {
      this.completion.resolve(reason);
    }
  }
}
