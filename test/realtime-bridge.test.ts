import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RealtimeVoiceBridgeCreateRequest } from "openclaw/plugin-sdk/realtime-voice";
import type { CodexNativeSession } from "../src/realtime-bridge.js";

const media = vi.hoisted(() => ({
  peers: [] as Array<{
    callbacks: { onAudio(audio: Buffer): void; onError(error: Error): void };
    createOffer: ReturnType<typeof vi.fn>;
    applyAnswer: ReturnType<typeof vi.fn>;
    sendAudio: ReturnType<typeof vi.fn>;
    close: ReturnType<typeof vi.fn>;
  }>,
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

vi.mock("../src/webrtc-audio-peer.js", () => ({
  CodexRealtimeWebRtcAudioPeer: {
    create: vi.fn(
      async ({ callbacks }: { callbacks: (typeof media.peers)[number]["callbacks"] }) => {
        const index = media.peers.length + 1;
        const peer = {
          callbacks,
          createOffer: vi.fn(async () => `offer-${index}`),
          applyAnswer: vi.fn(async () => undefined),
          sendAudio: vi.fn(),
          close: vi.fn(),
        };
        media.peers.push(peer);
        return peer;
      },
    ),
  },
}));

import { CodexRealtimeBridge } from "../src/realtime-bridge.js";

function createSession() {
  return {
    runtime: "codex-app-server",
    threadId: "thread-1",
    signal: new AbortController().signal,
    request: vi.fn(async () => undefined),
    onNotification: vi.fn(() => () => undefined),
  } as unknown as CodexNativeSession & { request: ReturnType<typeof vi.fn> };
}

function createRequest(overrides: Partial<RealtimeVoiceBridgeCreateRequest> = {}) {
  return {
    providerConfig: { model: "gpt-realtime", voice: "arbor" },
    onAudio: vi.fn(),
    onClearAudio: vi.fn(),
    onTranscript: vi.fn(),
    onEvent: vi.fn(),
    onReady: vi.fn(),
    onError: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  } as RealtimeVoiceBridgeCreateRequest;
}

async function finishConnect(
  bridge: CodexRealtimeBridge,
  session: ReturnType<typeof createSession>,
  answer = "answer-1",
) {
  const connecting = bridge.connect();
  await vi.waitFor(() => expect(session.request).toHaveBeenCalledOnce());
  bridge.handleNotification({
    method: "thread/realtime/sdp",
    params: { threadId: "thread-1", sdp: answer },
  });
  await connecting;
}

beforeEach(() => {
  vi.clearAllMocks();
  media.peers.splice(0);
});

describe("CodexRealtimeBridge", () => {
  it("negotiates V3, forwards native transcripts/audio, and stops cleanly", async () => {
    const session = createSession();
    const request = createRequest();
    const bridge = new CodexRealtimeBridge(session, request, session.signal);

    await finishConnect(bridge, session);

    expect(session.request).toHaveBeenNthCalledWith(
      1,
      "thread/realtime/start",
      {
        threadId: "thread-1",
        outputModality: "audio",
        transport: { type: "webrtc", sdp: "offer-1" },
        version: "v3",
        includeStartupContext: true,
        model: "gpt-realtime",
        voice: "arbor",
      },
      { signal: session.signal },
    );
    expect(media.peers[0]?.applyAnswer).toHaveBeenCalledWith("answer-1");
    expect(request.onReady).toHaveBeenCalledOnce();

    media.peers[0]?.callbacks.onAudio(Buffer.from([1, 2]));
    bridge.sendAudio(Buffer.from([3, 4]));
    bridge.handleNotification({
      method: "thread/realtime/transcript/done",
      params: { threadId: "thread-1", role: "assistant", text: "hello" },
    });
    bridge.handleNotification({
      method: "thread/realtime/itemAdded",
      params: {
        threadId: "thread-1",
        item: { type: "input_audio_buffer.speech_started" },
      },
    });

    expect(request.onAudio).toHaveBeenCalledWith(Buffer.from([1, 2]));
    expect(media.peers[0]?.sendAudio).toHaveBeenCalledWith(Buffer.from([3, 4]));
    expect(request.onTranscript).toHaveBeenCalledWith("assistant", "hello", true);
    expect(request.onClearAudio).toHaveBeenCalledWith("barge-in");

    bridge.close();
    await bridge.completion.promise;
    expect(session.request).toHaveBeenLastCalledWith(
      "thread/realtime/stop",
      { threadId: "thread-1" },
      { signal: session.signal, timeoutMs: 5_000 },
    );
    expect(request.onClose).toHaveBeenCalledWith("completed");
  });

  it("waits for the old reset close, then recovers with a fenced peer generation", async () => {
    const session = createSession();
    const request = createRequest();
    const bridge = new CodexRealtimeBridge(session, request, session.signal);
    await finishConnect(bridge, session);
    const oldPeer = media.peers[0]!;

    bridge.handleNotification({
      method: "thread/realtime/error",
      params: {
        threadId: "thread-1",
        message: "stream disconnected before completion: failed to read websocket message: reset",
      },
    });
    bridge.sendAudio(Buffer.from([9, 9]));
    expect(media.peers).toHaveLength(1);
    expect(oldPeer.close).toHaveBeenCalledOnce();
    expect(request.onEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "session.continuity.reset" }),
    );

    bridge.handleNotification({
      method: "thread/realtime/closed",
      params: { threadId: "thread-1", reason: "error" },
    });
    await vi.waitFor(() => expect(media.peers).toHaveLength(2));
    await vi.waitFor(() => expect(session.request).toHaveBeenCalledTimes(2));
    bridge.handleNotification({
      method: "thread/realtime/sdp",
      params: { threadId: "thread-1", sdp: "answer-2" },
    });
    await vi.waitFor(() => expect(request.onReady).toHaveBeenCalledTimes(2));

    expect(media.peers[1]?.sendAudio).toHaveBeenCalledWith(Buffer.from([9, 9]));
    oldPeer.callbacks.onAudio(Buffer.from([7, 7]));
    expect(request.onAudio).not.toHaveBeenCalledWith(Buffer.from([7, 7]));
    expect(request.onError).not.toHaveBeenCalled();
    expect(request.onClose).not.toHaveBeenCalled();
    bridge.close();
    await bridge.completion.promise;
  });

  it("recovers a bare connected transport close but treats arbitrary errors as terminal", async () => {
    const session = createSession();
    const request = createRequest();
    const bridge = new CodexRealtimeBridge(session, request, session.signal);
    await finishConnect(bridge, session);

    bridge.handleNotification({
      method: "thread/realtime/closed",
      params: { threadId: "thread-1", reason: "transport_closed" },
    });
    await vi.waitFor(() => expect(media.peers).toHaveLength(2));
    await vi.waitFor(() => expect(session.request).toHaveBeenCalledTimes(2));
    bridge.handleNotification({
      method: "thread/realtime/sdp",
      params: { threadId: "thread-1", sdp: "answer-2" },
    });
    await vi.waitFor(() => expect(request.onReady).toHaveBeenCalledTimes(2));

    bridge.handleNotification({
      method: "thread/realtime/error",
      params: { threadId: "thread-1", message: "authentication failed" },
    });
    await bridge.completion.promise;
    expect(request.onError).toHaveBeenCalledWith(
      expect.objectContaining({ message: "authentication failed" }),
    );
    expect(request.onClose).toHaveBeenCalledWith("error");
  });
});
