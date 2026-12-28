---
type: adr
id: 0079
title: Claim-versus-state advisory checks an operator-facing message before dispatch
status: accepted
date: 2026-12-28
owner: The Sourdaw team
sources:
    - scripts/claimStateCheck.ts
    - scripts/__tests__/claimStateCheck.spec.ts
    - .agents/skills/delivery-orchestration/references/claim-state-advisory.md
    - AGENTS.md
---

# 0079 — Claim-versus-state advisory checks an operator-facing message before dispatch

## Context

Automatic semantic review was retired (#5792), leaving no TypeSafe/System One integration in the
repository. The restated first slice of #4773 is a new non-review integration: an advisory check
for operator-facing messages. It follows the escalation refusal in #4746, which took six review
rounds to shake out claims that were false for some state. ADR 0046 records that this repository
has no code orchestrator, so the check can be made available to the orchestrator as a tool, not
enforced as a gate.

## Decision

1. The claim-versus-state advisory is `scripts/claimStateCheck.ts`, invoked through zsh as
   `zsh -c 'pnpm claims:check <input.json>'` from a checkout root. The caller supplies one JSON
   document with the operator-facing `message`, the enumerated `states` table and the `claims` the
   message makes.
2. Each claim is exactly one Noul, batched into one System One request. The shared state is the
   message and the state table. The question asks whether the claim holds in every enumerated
   state, with criteria separating that from a state that contradicts it. Code maps the probability
   to an advisory reading using 0.7 and 0.3 as starting bands; the orchestrator decides what to do.
3. The readings are advice and never a gate: no required check, no CI workflow and no delivery
   step. Any reading exits 0. Invalid input exits 2; a provider, transport or malformed-response
   failure exits 1 and prints no reading, so a failed call is an error, never a no. A missing key
   exits 1 before any network call.
4. The provider contract is explicit: `https://api.typesafe.ai/v1/systemone`, model pinned to
   `jev-1.16.0` (the current LTSafe model at this decision), and `TYPESAFE_API_KEY` sent as a Bearer
   token. Environment variables do not redirect the endpoint, swap the model or enable SDK
   logging. A response whose model is not the pinned model is an error. Tests use an injected fake
   transport and make no live call. `--print-request` prints the request body as pretty-printed
   JSON without reading the key or using the network; the wire body is the same JSON serialized
   compactly, and headers are not printed.
5. The operator's `TYPESAFE_API_KEY` is exported from `~/.zshenv`. zsh reads that file for every
   invocation, including non-interactive `zsh -c`, while a plain non-interactive bash does not, so a
   missing-key report from plain bash reports the shell, not the key. The old
   `.env.sourdaw-semantic` file is absent. The key is never printed or committed. The invocation and
   this key-location fact live in the delivery reference and root AGENTS, where future sessions read
   them.
6. A live check sends the trimmed message, state table and claims to TypeSafe and spends input
   tokens against the operator's account; output tokens are free. Any live call, including
   verification probes, needs the owner's explicit spend approval before it runs. That content goes
   out without redaction or screening, so callers must include no credentials or other secrets.

## Consequences

The check is advisory and cannot block or approve a change; the orchestrator still owns the
message. It judges only the claims the caller declares, so an unlisted claim is unchecked. Nothing
runs it automatically, so each use is a deliberate spend. The thresholds are starting reads, not a
gate, and should be tuned only against cases the author did not tune on. The capability is
exercised by its fake-transport spec; a live verification needs separate owner spend approval and
is recorded in the delivery evidence.
