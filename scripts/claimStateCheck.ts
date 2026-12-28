#!/usr/bin/env node
/**
 * Claim-versus-state advisory for operator-facing messages (#4773, ADR 0079).
 *
 * The caller supplies the operator-facing message, the enumerated state table and the claims the
 * message makes. One Noul per claim asks TypeSafe's Jev whether that claim holds in every state
 * in the table. The readings are advice for the orchestrator: they never block dispatch and never
 * fail the run. Invalid input exits 2; a missing key, provider/transport failure or malformed or
 * mismatched response exits 1 with no reading.
 *
 *   zsh -c 'pnpm claims:check <input.json>'
 *   pnpm claims:check --print-request <input.json>   # request preview, no key, no network
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Explicit endpoint and model: environment variables must not redirect them or swap the model. */
export const CLAIM_STATE_ENDPOINT = 'https://api.typesafe.ai/v1/systemone';
export const CLAIM_STATE_MODEL = 'jev-1.16.0';
export const CLAIM_STATE_API_KEY_ENV = 'TYPESAFE_API_KEY';
export const CLAIM_STATE_HOLDS_THRESHOLD = 0.7;
export const CLAIM_STATE_LIKELY_FALSE_THRESHOLD = 0.3;

const REQUEST_TIMEOUT_MS = 30_000;
const FAILURE_DETAIL_LIMIT = 400;
const USAGE = 'usage: pnpm claims:check [--print-request] <input.json>';

export type ClaimStateFetch = (url: string, init: RequestInit) => Promise<Response>;
export type ClaimStateIO = { readonly write: (text: string) => void; readonly writeError: (text: string) => void };
export type ClaimStateEntry = { readonly id: string; readonly description: string };
export type ClaimStateClaim = { readonly id: string; readonly text: string };
export type ClaimStateInput = {
    readonly message: string;
    readonly states: readonly ClaimStateEntry[];
    readonly claims: readonly ClaimStateClaim[];
};
export type ClaimStateReading = 'holds-across-states' | 'unsettled' | 'likely-false-in-some-state';
export type ClaimStateReadingEntry = {
    readonly id: string;
    readonly claim: string;
    readonly probability: number;
    readonly reading: ClaimStateReading;
};
export type ClaimStateReport = {
    readonly model: string;
    readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
    readonly readings: readonly ClaimStateReadingEntry[];
};

type ClaimStateQuestion = {
    readonly type: 'noul';
    readonly instructions: string;
    readonly criteria: { readonly true: string; readonly false: string };
};
type ClaimStateRequest = {
    readonly model: string;
    readonly state: { readonly message: string; readonly state_table: readonly ClaimStateEntry[] };
    readonly questions: Readonly<Record<string, ClaimStateQuestion>>;
};

/** Usage, malformed input and an unreadable input file are the caller's to repair (exit 2). */
class ClaimStateInputError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorDetail(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function requiredInputText(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new ClaimStateInputError(`${label} must be a non-empty string`);
    }
    return value.trim();
}

function readStates(value: unknown): ClaimStateEntry[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new ClaimStateInputError('states must be a non-empty array');
    }
    const states: ClaimStateEntry[] = [];
    const ids = new Set<string>();
    for (const [index, entry] of value.entries()) {
        if (!isRecord(entry)) {
            throw new ClaimStateInputError(`states[${String(index)}] must be an object`);
        }
        const id = requiredInputText(entry.id, `states[${String(index)}].id`);
        if (ids.has(id)) {
            throw new ClaimStateInputError(`states has duplicate id ${JSON.stringify(id)}`);
        }
        ids.add(id);
        states.push({ id, description: requiredInputText(entry.description, `states[${String(index)}].description`) });
    }
    return states;
}

function readClaims(value: unknown): ClaimStateClaim[] {
    if (!Array.isArray(value) || value.length === 0) {
        throw new ClaimStateInputError('claims must be a non-empty array');
    }
    const claims: ClaimStateClaim[] = [];
    const ids = new Set<string>();
    for (const [index, entry] of value.entries()) {
        if (!isRecord(entry)) {
            throw new ClaimStateInputError(`claims[${String(index)}] must be an object`);
        }
        const id = requiredInputText(entry.id, `claims[${String(index)}].id`);
        if (ids.has(id)) {
            throw new ClaimStateInputError(`claims has duplicate id ${JSON.stringify(id)}`);
        }
        ids.add(id);
        claims.push({ id, text: requiredInputText(entry.text, `claims[${String(index)}].text`) });
    }
    return claims;
}

function parseClaimStateInput(value: unknown): ClaimStateInput {
    if (!isRecord(value)) {
        throw new ClaimStateInputError('input must be a JSON object');
    }
    return {
        message: requiredInputText(value.message, 'message'),
        states: readStates(value.states),
        claims: readClaims(value.claims),
    };
}

function parseClaimStateText(text: string, source: string): ClaimStateInput {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch {
        throw new ClaimStateInputError(`${source} is not valid JSON`);
    }
    try {
        return parseClaimStateInput(value);
    } catch (error) {
        if (error instanceof ClaimStateInputError) {
            throw new ClaimStateInputError(`${source}: ${error.message}`);
        }
        throw error;
    }
}

type ClaimStateArgs =
    { readonly help: true } | { readonly help: false; readonly inputPath: string; readonly printRequest: boolean };

function parseClaimStateArgs(args: readonly string[]): ClaimStateArgs {
    if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
        return { help: true };
    }
    let printRequest = false;
    let inputPath: string | undefined;
    for (const arg of args) {
        if (arg === '--print-request') {
            if (printRequest) {
                throw new ClaimStateInputError('--print-request was given twice');
            }
            printRequest = true;
            continue;
        }
        if (arg.startsWith('-')) {
            throw new ClaimStateInputError(`unknown option ${arg}`);
        }
        if (inputPath !== undefined) {
            throw new ClaimStateInputError('expected exactly one input file');
        }
        inputPath = arg;
    }
    if (inputPath === undefined) {
        throw new ClaimStateInputError('missing input file');
    }
    return { help: false, inputPath, printRequest };
}

function buildClaimStateRequest(input: ClaimStateInput): ClaimStateRequest {
    const questions: Array<[string, ClaimStateQuestion]> = input.claims.map((claim) => [
        claim.id,
        {
            type: 'noul',
            instructions: `The claim ${JSON.stringify(claim.text)} made in \`message\` holds in every state listed in \`state_table\`.`,
            criteria: {
                true: 'Every state listed in `state_table` makes the claim true.',
                false: 'At least one state listed in `state_table` is a state in which the claim is false.',
            },
        },
    ]);
    return {
        model: CLAIM_STATE_MODEL,
        state: { message: input.message, state_table: input.states },
        questions: Object.fromEntries(questions),
    };
}

function readClaimStateReading(probability: number): ClaimStateReading {
    if (probability >= CLAIM_STATE_HOLDS_THRESHOLD) {
        return 'holds-across-states';
    }
    if (probability <= CLAIM_STATE_LIKELY_FALSE_THRESHOLD) {
        return 'likely-false-in-some-state';
    }
    return 'unsettled';
}

function requiredResponseText(value: unknown, label: string): string {
    if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`TypeSafe response ${label} must be a non-empty string`);
    }
    return value;
}

function nonNegativeInteger(value: unknown, label: string): number {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
        throw new Error(`TypeSafe response ${label} must be a non-negative integer`);
    }
    return value;
}

function readClaimStateReport(value: unknown, claims: readonly ClaimStateClaim[]): ClaimStateReport {
    if (!isRecord(value)) {
        throw new Error('TypeSafe response must be a JSON object');
    }
    const model = requiredResponseText(value.model, 'model');
    if (model !== CLAIM_STATE_MODEL) {
        throw new Error(`TypeSafe answered with model ${JSON.stringify(model)}, not the pinned ${CLAIM_STATE_MODEL}`);
    }
    const usage = value.usage;
    if (!isRecord(usage)) {
        throw new Error('TypeSafe response has no usage object');
    }
    const inputTokens = nonNegativeInteger(usage.input_tokens, 'usage.input_tokens');
    const outputTokens = nonNegativeInteger(usage.output_tokens, 'usage.output_tokens');
    const answers = value.answers;
    if (!isRecord(answers)) {
        throw new Error('TypeSafe response has no answers object');
    }
    const claimIds = new Set(claims.map((claim) => claim.id));
    for (const id of Object.keys(answers)) {
        if (!claimIds.has(id)) {
            throw new Error(`TypeSafe returned an answer for unknown claim ${JSON.stringify(id)}`);
        }
    }
    const readings = claims.map((claim): ClaimStateReadingEntry => {
        const answer = answers[claim.id];
        if (!isRecord(answer)) {
            throw new Error(`TypeSafe returned no answer object for claim ${JSON.stringify(claim.id)}`);
        }
        if (answer.type !== 'noul') {
            throw new Error(`TypeSafe answer for claim ${JSON.stringify(claim.id)} is not a noul`);
        }
        const probability = answer.noul;
        if (typeof probability !== 'number' || !Number.isFinite(probability) || probability < 0 || probability > 1) {
            throw new Error(`TypeSafe noul for claim ${JSON.stringify(claim.id)} is not a probability between 0 and 1`);
        }
        return { id: claim.id, claim: claim.text, probability, reading: readClaimStateReading(probability) };
    });
    return { model, usage: { inputTokens, outputTokens }, readings };
}

function boundedDetail(text: string): string {
    const trimmed = text.trim();
    if (trimmed.length <= FAILURE_DETAIL_LIMIT) {
        return trimmed;
    }
    return `${trimmed.slice(0, FAILURE_DETAIL_LIMIT)}…`;
}

function readFailureDetail(body: string): string {
    const trimmed = body.trim();
    if (trimmed === '') {
        return 'empty response body';
    }
    let value: unknown;
    try {
        value = JSON.parse(trimmed);
    } catch {
        return boundedDetail(trimmed);
    }
    if (!isRecord(value)) {
        return boundedDetail(trimmed);
    }
    if (typeof value.detail === 'string') {
        return boundedDetail(value.detail);
    }
    if (Array.isArray(value.detail)) {
        const messages = value.detail.flatMap((entry) =>
            isRecord(entry) && typeof entry.msg === 'string' ? [entry.msg] : []
        );
        if (messages.length > 0) {
            return boundedDetail(messages.join('; '));
        }
    }
    return boundedDetail(trimmed);
}

async function requestClaimStateAdvisory(
    request: ClaimStateRequest,
    claims: readonly ClaimStateClaim[],
    apiKey: string,
    fetchImpl: ClaimStateFetch
): Promise<ClaimStateReport> {
    let response: Response;
    try {
        response = await fetchImpl(CLAIM_STATE_ENDPOINT, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${apiKey}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
            body: JSON.stringify(request),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
    } catch (error) {
        throw new Error(`TypeSafe request failed before a response: ${errorDetail(error)}`, { cause: error });
    }
    let body: string;
    try {
        body = await response.text();
    } catch (error) {
        throw new Error(`TypeSafe response could not be read: ${errorDetail(error)}`, { cause: error });
    }
    if (!response.ok) {
        throw new Error(`TypeSafe request failed with HTTP ${String(response.status)}: ${readFailureDetail(body)}`);
    }
    let value: unknown;
    try {
        value = JSON.parse(body);
    } catch {
        throw new Error('TypeSafe returned a response that is not JSON');
    }
    return readClaimStateReport(value, claims);
}

function readClaimStateApiKey(env: NodeJS.ProcessEnv): string {
    const key = env[CLAIM_STATE_API_KEY_ENV];
    if (typeof key !== 'string' || key.trim() === '') {
        throw new Error(
            `${CLAIM_STATE_API_KEY_ENV} is not set in this shell. It is exported from the operator's ~/.zshenv; ` +
                'zsh reads that file for every invocation (including zsh -c), while a plain non-interactive bash does ' +
                'not. Run this with zsh, e.g. ' +
                "zsh -c 'pnpm claims:check <input.json>'. The key is never printed or committed."
        );
    }
    return key.trim();
}

function formatClaimStateReport(report: ClaimStateReport): string {
    const lines = [
        `Claim-versus-state advisory (not a gate). Model ${report.model}; ` +
            `input ${String(report.usage.inputTokens)} tokens, output ${String(report.usage.outputTokens)} tokens.`,
    ];
    for (const entry of report.readings) {
        const claim = entry.claim.replaceAll(/\s+/g, ' ');
        const id = entry.id.replaceAll(/\s+/g, ' ');
        lines.push(`  [${entry.reading} p=${String(entry.probability)}] ${id}: ${claim}`);
    }
    lines.push('Readings are advice for the orchestrator before dispatching the message; they never block it.');
    return `${lines.join('\n')}\n`;
}

export async function runClaimStateCli(
    args: readonly string[],
    io: ClaimStateIO,
    env: NodeJS.ProcessEnv,
    fetchImpl: ClaimStateFetch
): Promise<number> {
    try {
        const parsed = parseClaimStateArgs(args);
        if (parsed.help) {
            io.write(`${USAGE}\n`);
            return 0;
        }
        let text: string;
        try {
            text = readFileSync(parsed.inputPath, 'utf8');
        } catch (error) {
            throw new ClaimStateInputError(`cannot read ${parsed.inputPath}: ${errorDetail(error)}`);
        }
        const input = parseClaimStateText(text, parsed.inputPath);
        const request = buildClaimStateRequest(input);
        if (parsed.printRequest) {
            io.write(`${JSON.stringify(request, null, 2)}\n`);
            return 0;
        }
        const apiKey = readClaimStateApiKey(env);
        const report = await requestClaimStateAdvisory(request, input.claims, apiKey, fetchImpl);
        io.write(formatClaimStateReport(report));
        return 0;
    } catch (error) {
        if (error instanceof ClaimStateInputError) {
            io.writeError(`claims:check: ${error.message}\n${USAGE}\n`);
            return 2;
        }
        io.writeError(`claims:check: ${errorDetail(error)}\n`);
        return 1;
    }
}

const entry = process.argv[1];
if (entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url)) {
    process.exitCode = await runClaimStateCli(
        process.argv.slice(2),
        {
            write: (text) => process.stdout.write(text),
            writeError: (text) => process.stderr.write(text),
        },
        process.env,
        fetch
    );
}
