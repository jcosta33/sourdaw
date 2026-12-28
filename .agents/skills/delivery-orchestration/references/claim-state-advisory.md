# Claim-versus-state advisory

The claim-versus-state advisory checks an operator-facing message before dispatch: one TypeSafe
System One Noul per claim, judged over the message's enumerated state table. It is advice for the
orchestrator and never a gate, a required check or part of the retired `review:semantic` path. See
[ADR 0079](../../../decisions/0079-claim-versus-state-advisory.md).

## When to use it

Use it when an operator-facing message — a brief, PR description, comment, refusal or status
update — makes claims about a state that has several enumerated cases. The caller lists each claim
the message makes. A claim that does not hold in every state reads low, pointing at wording to
narrow or qualify. The check never blocks the message; you decide what to change.

A live run sends the trimmed `message`, `states` and `claims` to TypeSafe and spends input tokens
against the operator's account (output tokens are free). Do not start one without the spend
approval the assignment requires. That content goes out without redaction or screening, so include
no credentials or other secrets.

## Input

Write one JSON file with three non-empty fields:

```json
{
    "message": "The guard is clear and the manifest is missing baseSha.",
    "states": [
        { "id": "guards_clear", "description": "Both guards completed green." },
        { "id": "guard_held", "description": "A guard is still running." },
        { "id": "manifest_missing_base", "description": "The manifest exists and has no baseSha." }
    ],
    "claims": [
        { "id": "guards", "text": "The guard is clear." },
        { "id": "manifest", "text": "The manifest is missing baseSha." }
    ]
}
```

`message` is the operator-facing text. `states` enumerates the state cases it must be true across,
each with the description a reader needs to judge it. `claims` lists the assertions the message
makes; ids are unique and name the answers. Claims are not extracted from the message, so list
every claim the advisory must judge.

## Invocation

Run from a checkout root through zsh:

```sh
zsh -c 'pnpm claims:check path/to/claims.json'
```

The operator's `TYPESAFE_API_KEY` is exported from `~/.zshenv`. zsh reads that file for every
invocation, including non-interactive `zsh -c`, while a plain non-interactive bash does not read
it, so a missing-key report from plain bash is reporting the shell, not the key. Never commit the
key or print its value; the tool reads it from the environment and prints only the request body and
readings.

Inspect the request body the tool would send as pretty-printed JSON, without a key or a network
call:

```sh
pnpm claims:check --print-request path/to/claims.json
```

The preview shows the same JSON object that the wire body carries in compact form; headers and the
key are not printed. `pnpm claims:check --help` prints the usage line. The endpoint and model are
pinned in `scripts/claimStateCheck.ts`; `TYPESAFE_BASE_URL`, `TYPESAFE_DEFAULT_MODEL` and
`TYPESAFE_LOG_LEVEL` do not change them. A response naming a model other than the pinned model is
an error.

## Reading the output

One line per claim prints its id, the Noul probability and a reading:

```text
Claim-versus-state advisory (not a gate). Model jev-1.16.0; input 120 tokens, output 8 tokens.
  [holds-across-states p=0.96] guards: The guard is clear.
  [likely-false-in-some-state p=0.08] manifest: The manifest is missing baseSha.
Readings are advice for the orchestrator before dispatching the message; they never block it.
```

A probability at or above 0.7 reads `holds-across-states`; at or below 0.3 it reads
`likely-false-in-some-state`; between them it reads `unsettled`. A reading never fails the command:
every reading exits 0. Invalid input or arguments exit 2. A missing key exits 1 before any network
call. A provider, transport or malformed-response failure exits 1 with no reading, so a failed call
cannot be mistaken for a no.

Its owning spec uses an injected fake transport and makes no live call:

```sh
pnpm guard --profile focused -- pnpm test:run scripts/__tests__/claimStateCheck.spec.ts
```
