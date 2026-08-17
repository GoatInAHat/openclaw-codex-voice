declare module "openclaw/plugin-sdk/realtime-voice" {
  import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";

  export type RealtimeVoiceAudioFormat =
    | { encoding: "g711_ulaw"; sampleRateHz: 8000; channels: 1 }
    | { encoding: "pcm16"; sampleRateHz: 24000; channels: 1 };

  export type RealtimeVoiceCloseReason = "completed" | "error";

  export type RealtimeVoiceBridge = {
    supportsToolResultContinuation?: boolean;
    supportsToolResultSuppression?: boolean;
    handlesInputAudioBargeIn?: boolean;
    connect(): Promise<void>;
    sendAudio(audio: Buffer): void;
    setMediaTimestamp(ts: number): void;
    sendUserMessage?(text: string): void;
    triggerGreeting?(instructions?: string): void;
    handleBargeIn?(): void;
    submitToolResult(callId: string, result: unknown): void | Promise<void>;
    acknowledgeMark(markName?: string): void;
    close(): void;
    isConnected(): boolean;
  };

  export type RealtimeVoiceBridgeCreateRequest = {
    cfg?: OpenClawConfig;
    agentId?: string;
    sessionKey?: string;
    providerConfig: Record<string, unknown>;
    audioFormat?: RealtimeVoiceAudioFormat;
    instructions?: string;
    onAudio: (audio: Buffer) => void;
    onClearAudio: (reason?: "barge-in") => void;
    onTranscript?: (role: "user" | "assistant", text: string, isFinal: boolean) => void;
    onAgentEvent?: (event: {
      stream: string;
      data: Record<string, unknown>;
      sessionKey?: string;
    }) => void | Promise<void>;
    onEvent?: (event: {
      direction: "client" | "server";
      type: string;
      detail?: string;
      itemId?: string;
      responseId?: string;
    }) => void;
    onReady?: () => void;
    onError?: (error: Error) => void;
    onClose?: (reason: RealtimeVoiceCloseReason) => void;
  } & Record<string, unknown>;

  export type RealtimeVoiceProviderPlugin = {
    id: string;
    label: string;
    autoSelectOrder?: number;
    capabilities: {
      transports: Array<"webrtc" | "provider-websocket" | "gateway-relay" | "managed-room">;
      brain?: "agent-consult" | "codex-realtime";
      handlesAgentConsult?: boolean;
      inputAudioFormats: RealtimeVoiceAudioFormat[];
      outputAudioFormats: RealtimeVoiceAudioFormat[];
      supportsBargeIn?: boolean;
      handlesInputAudioBargeIn?: boolean;
    };
    resolveConfig(context: {
      cfg: OpenClawConfig;
      rawConfig: Record<string, unknown>;
    }): Record<string, unknown>;
    isConfigured(context: {
      cfg?: OpenClawConfig;
      providerConfig: Record<string, unknown>;
    }): boolean;
    createBridge(request: RealtimeVoiceBridgeCreateRequest): RealtimeVoiceBridge;
  };

  export const REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ: RealtimeVoiceAudioFormat;
  export const REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ: RealtimeVoiceAudioFormat;
  export function convertPcmToMulaw8k(audio: Buffer, sampleRateHz: number): Buffer;
  export function mulawToPcm(audio: Buffer): Buffer;
  export function resamplePcm(audio: Buffer, sourceRateHz: number, targetRateHz: number): Buffer;
}

declare module "openclaw/plugin-sdk/realtime-voice-audio-queue" {
  export function createRealtimeVoiceAudioQueue(policy: "reject-newest"): {
    clear(): void;
    dequeue(): Buffer | undefined;
    drain(): Buffer[];
    enqueue(audio: Buffer): boolean;
  };
}
