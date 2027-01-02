# Privacy

This page describes the current implementation. It is not a promise about code
that has not shipped yet.

## Local data

Project state is persisted locally on the browser or desktop surface in use.
Desktop can read and write user-selected project and audio files. Downloaded
models and their caches are stored locally.

## Optional hosted AI

Hosted AI is an optional desktop feature. Depending on the request, it may send
system instructions, prompt text, project context, metadata, MIDI, lyrics,
filenames, or preset information to the selected Anthropic, OpenAI, or
OpenAI-compatible provider. Sourdaw's current hosted-request policy rejects
microphone audio, raw audio, renders, stems, reference audio, generated media,
and listening audio. That is application policy, not enforcement by provider
transport.

Provider retention for application state, abuse monitoring, prompt caches,
safety/legal exceptions, and other retention is unknown to Sourdaw. Check the
provider's policy before sending project material.

Desktop credentials are entered in Preferences and sent once to the native provider gateway to
create a volatile session. The key is not saved in Preferences, project files, renderer status,
chat, logs, or collaboration data; subsequent requests use only the opaque session ID. Desktop
CLAP plugins run in the native application process and are not a credential isolation boundary.
Sessions end when Sourdaw restarts, so credentials must be entered again. The browser has no hosted
credential surface; its OpenAI-compatible provider path is loopback-only and carries no credential.

## Models

Some model code is bundled while model weights are downloaded directly on demand
and cached locally. Code licenses and model-weight terms are separate questions;
the presence of a code package does not grant rights to every weight it can load.

## Collaboration and network traffic

Direct WebRTC collaboration uses STUN for connection discovery. STUN operators
receive connection metadata including source IP, and their own policies apply.
Peers may also learn each other's public IP during connection setup; the data
channel is direct when connectivity allows.

Native LAN collaboration discovery uses mDNS.

Sourdaw sends no application telemetry or analytics. Optional desktop update checks
(off by default) send a read-only request to GitHub Releases with no user or
project data, and GitHub sees the network address. AI providers, model hosts,
STUN operators may log traffic under their own policies.

## Contact

For general questions, use [GitHub issues](https://github.com/jcosta33/sourdaw/issues).
For vulnerabilities, use [GitHub Private Vulnerability Reporting](https://github.com/jcosta33/sourdaw/security)
and do not open a public issue first.
