# openclaw-codex-voice

An OpenClaw realtime voice provider that runs the bound OpenClaw session through Codex Realtime V3. Codex owns transcription, turn detection, interruption, speech, and native tool execution; this plugin only binds that session to OpenClaw's existing realtime audio contract.

## Compatibility

The plugin requires OpenClaw's Codex app-server harness and its provider-native realtime session contract. The currently published `openclaw@2026.8.1-beta.2` package exposes only part of that contract. Until the remaining host contract lands in an OpenClaw release, use the companion [`codex/realtime-provider-context`](https://github.com/GoatInAHat/openclaw/tree/codex/realtime-provider-context) branch.

Subscription OAuth requires the Codex app-server `stdio` transport. Realtime V3 then negotiates WebRTC internally through app-server; no OpenAI API key is accepted by this provider.

## Install from source

```sh
pnpm install
pnpm build
openclaw plugins install -l /absolute/path/to/openclaw-codex-voice
```

Configure the shared Talk contract:

```json5
{
  plugins: {
    entries: {
      codex: {
        config: {
          appServer: { transport: "stdio", homeScope: "user" },
        },
      },
      "codex-voice": { enabled: true },
    },
  },
  talk: {
    realtime: {
      provider: "codex",
      brain: "codex-realtime",
      transport: "gateway-relay",
      providers: {
        codex: { voice: "arbor" },
      },
    },
  },
}
```

Existing realtime surfaces select provider `codex` through their own normal configuration. The plugin does not replace or patch Discord, Voice Call, meeting, telephony, admission, routing, transcript presentation, or verbose-mode behavior.

The compatible host contract keeps those surface integrations in OpenClaw. This plugin owns only Codex session binding, the Realtime V3 protocol, and its local WebRTC/Opus media peer. Codex performs transcription, turn detection, interruption, speech generation, and tool execution on the existing OpenClaw session.

## Develop

```sh
pnpm install
pnpm check
```

The package contains no Codex or OpenClaw runtime fork. Unit tests mock only the host boundary; live E2E testing requires a compatible OpenClaw checkout, a signed-in Codex home, and an existing audio surface.

The reference E2E uses two Discord bot clients and real Opus audio in a fresh local container. It verifies native Codex transcription, Arbor speech, multi-turn session continuity, OpenClaw tool execution, channel text output, and recovery from an app-server realtime transport reset without using a user account or host microphone.
