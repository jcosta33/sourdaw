# AI Stack

This page separates code in the repository from features admitted for the current
source build. Model weights are separate artifacts with separate terms.

## Language models

- Hosted Anthropic, OpenAI, and OpenAI-compatible providers are available through the desktop
  native gateway and plan project edits (and chat). Configure them from Preferences; the password
  draft is sent once to native to create a volatile session, then cleared. Only the opaque session ID
  is retained for requests, and users re-enter credentials after restarting Sourdaw.
- The exact pinned WebLLM conversions admitted by
  [ADR 0037](../../.agents/decisions/0037-admit-webllm-qwen-conversions-under-apache-2.0.md)
  (Qwen3 1.7B, 4B, and 8B) and
  [ADR 0060](../../.agents/decisions/0060-admit-webllm-llama-3-1-70b-under-the-llama-3-1-community-license.md)
  (Llama 3.1 70B Instruct, offered as the Large tier) are available on browser and desktop release
  surfaces. Local WebLLM models (Light, Standard, Pro, and Large) only chat and answer questions in
  Explain; planning project edits requires a hosted provider. Large requires roughly 42.1 GB of
  memory and carries the Llama 3.1 Community License with its separate notice and acceptable-use
  duties. WebLLM may be selected on any platform, but runtime use still requires WebGPU; explicit
  selection fails closed when that capability is unavailable and never falls back to a hosted
  provider. Artifact admission is separate from runtime capability: the release manifest pins and
  verifies each artifact before storage or inference. ADR 0037 records the remaining unproven exact
  Qwen checkpoint mapping and build inputs; ADR 0060 records the Llama admission's own
  checkpoint-mapping gap. Those gaps must not be represented as proven provenance. Browser hosted
  credentials are not supported. An unauthenticated OpenAI-compatible loopback endpoint remains a
  local browser path.

## Audio and speech models

| Capability      | Current truth                                                                                                                                                               |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Basic Pitch     | Bundled and admitted for audio-to-MIDI.                                                                                                                                     |
| Kokoro          | Code is present and admitted on demand; voice weights are downloaded and cached locally.                                                                                    |
| DDSP            | Code is present but withheld from release behind the admission gate pending a verified checkpoint weight license; checkpoints are neither bundled nor offered for download. |
| Whisper         | Desktop-native dictation uses a cached or explicitly supplied local model.                                                                                                  |
| RAVE            | Unavailable; its model path is withheld from admission.                                                                                                                     |
| Stem separation | Unavailable; no compatible model is admitted.                                                                                                                               |

Whisper download consent, release admission, size and digest checks, cancellation, and native
installation remain in the operation; its repository reads the pinned artifact and computes the
digest. Kokoro rendering admits the known voice and owns render cancellation, while its repository
fetches and verifies the voice embedding before caching it and returning a separate style slice.

The source tree can contain runtime code, manifests, and integration paths that
are not release-admitted. Admission is the product boundary, not the import graph.
Code licenses also do not settle the license or redistribution terms for model
weights. Check the terms attached to each downloaded artifact.

## Actions

Model output does not write project state directly. Only admitted actions can
pass validation and any required confirmation into the shared application action
path. Each action inherits only the persistence, undo, and collaboration
semantics that its existing path provides.
