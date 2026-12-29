<div align="center">
  <img src="./public/icon-transparent.png" alt="Sourdaw" width="160">

# Sourdaw

**An open-source digital audio workstation for the browser and desktop.**

[Open the studio](https://app.sourdaw.studio/) · [Website](https://www.sourdaw.studio/) · [User manual](./docs/manual/README.md) · [Build from source](#run-it)

**“If I can vibe code, can I vibe mix?”**

[![Concrete Pulse playing in Sourdaw. The kick, clap and hi-hats sit between the instrument browser and the master effects.](./docs/concrete-pulse.png)](https://app.sourdaw.studio/)

</div>

## Try it

**Concrete Pulse** is the editable techno project shown above.

1. Open [Sourdaw](https://app.sourdaw.studio/) in a Chromium-based browser.
2. Open the **Project menu** next to the project name and choose **Load Demo Project…**.
3. Select **Concrete Pulse** and press **Play**.

## Recording and instruments

Record audio, play MIDI, arrange clips and automate your mix. You can save
projects locally and collaborate with other musicians.

- [Toaster](./docs/manual/devices/16-toaster.md) is a drum machine with 16 pads and a step sequencer.
  Choose **To timeline** to include your pattern in an export.
- [Fermenter](./docs/manual/devices/17-fermenter.md) is a synth with wavetable and analog-style oscillators.
  Hold a note and adjust **Cutoff** in the **Filter** tab.
- [Crumbs](./docs/manual/devices/18-crumbs.md) is a sampler that lets you play a recording from a MIDI keyboard.

## Mix with an agent

You can ask the built-in AI agent to edit tracks, clips, MIDI, devices,
routing and automation. For example, ask it to turn down the bass track.
Use **Undo** to restore the previous level.

Sourdaw checks proposed edits and asks for confirmation when needed.

- **Local models** run through WebLLM on the web and desktop with WebGPU.
  If WebGPU is unavailable, Sourdaw won’t silently switch to a hosted provider.
- **Hosted models** from Anthropic, OpenAI and OpenAI-compatible providers
  connect through the desktop app. Configure them in **Preferences**.
- **Audio tools** include Basic Pitch for audio-to-MIDI conversion, MIDI pattern
  generation and mix analysis. The desktop app also supports dictation with Whisper.

See the [AI stack](./docs/architecture/09-ai-stack.md) for model downloads,
platform requirements and limitations.

## Run it

Sourdaw is in **active alpha**. The [web app](https://app.sourdaw.studio/) is
available now. For desktop, build from `main`. There are no versioned releases
or signed installers yet.

### Prerequisites

- Node.js `>=26.15.1 <27` ([pinned version](./.node-version))
- pnpm `12.31.0` ([package manifest](./package.json))
- Rust `1.99.1` for desktop and native work ([toolchain](./rust-toolchain.toml))

### Browser app

```sh
pnpm install
pnpm dev
```

Open the local URL printed by Vite. Run `pnpm build` for a production build.

If you’re running the optional collaboration relay, install its dependencies separately.

```sh
npm --prefix server ci --include=dev
```

### Desktop app

```sh
pnpm install
pnpm desktop:build
```

This creates a local macOS arm64 package with an ad hoc signature.
It has no distribution signature, notarization or automatic updates.
The build stays on your machine. See the [release guide](./docs/release.md).

## Under the hood

| Area          | Where to look                                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Studio        | [Product modules](./src/modules/) and [app setup](./src/app/) use TypeScript, React, Vite and Web Audio. An Automerge document ties editing, undo, persistence and collaboration together. |
| Desktop       | [Electron](./electron/) runs the same app and connects it to native audio through a preload bridge and IPC.                                                                                |
| Audio         | [Rust crates](./crates/) handle DSP, audio I/O and desktop hosting for CLAP and VST® 3 plugins. The repository also includes prebuilt WebAssembly packages.                                |
| Collaboration | Sessions connect directly over WebRTC. There’s an [optional authenticated WebSocket relay](./server/) and native LAN discovery. Sourdaw doesn’t run a hosted collaboration service.        |

[Developer docs](./docs/README.md) · [Contributing](./CONTRIBUTING.md) · [Security](./SECURITY.md) · [Privacy](./PRIVACY.md)

## Licensing

Sourdaw-owned source is licensed under [Apache-2.0](./LICENSE). Dependencies,
samples, model weights and other third-party material retain their own terms.
See the [third-party notices](./public/legal/THIRD-PARTY-NOTICES.md).

VST is a registered trademark of Steinberg Media Technologies GmbH.
