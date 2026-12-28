# Architecture ADR 0037: Retire native Mistral inference

- Status: Accepted
- Supersedes: the native-local portions of Architecture ADR 0013 and Architecture ADR 0036

> Shell note (2026-12-28): [ADR 0029](../../../.agents/decisions/0029-electron-desktop-shell.md) (2026-08-19) removed the Tauri v2 shell and made Electron the desktop shell. The desktop shell still does not load, manage, or execute a local language model; the Tauri wording below records the shell at the time of this decision.

## Context

The desktop shell previously owned a local model lifecycle, inference commands, cancellation, generated ACL, and a renderer adapter. That duplicate execution surface increased packaging and platform risk without changing the validated AI action boundary.

## Decision

Sourdaw supports browser WebLLM and configured hosted Anthropic, OpenAI, and OpenAI-compatible providers. The Tauri shell does not load, manage, or execute a local language model, and it exposes no language-model command or permission.

Saved backend preferences outside the supported set normalize to automatic mode during preference writes. Automatic mode uses available browser WebLLM only and fails closed when it is unavailable. A hosted provider requires explicit selection and the existing remote-data disclosure; explicit selections remain fail-closed.

Provider protocol, data-policy disclosure, token budgets, cancellation, and AgentRun evidence remain provider-neutral. AI-proposed changes continue through the validated command and confirmation boundary; retiring one inference placement does not create a new write path.

## Consequences

The application no longer ships local-model assets, model lifecycle controls, native inference dependencies, or native inference ACL. Browser-local and hosted operation remain independently selectable and observable; Automatic mode never exports prompt data to a hosted provider.
