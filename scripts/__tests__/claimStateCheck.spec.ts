import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    CLAIM_STATE_API_KEY_ENV,
    CLAIM_STATE_ENDPOINT,
    CLAIM_STATE_MODEL,
    runClaimStateCli,
    type ClaimStateFetch,
    type ClaimStateIO,
} from '../claimStateCheck';

const directories: string[] = [];
afterEach(() => {
    for (const directory of directories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function writeInput(contents: string): string {
    const directory = mkdtempSync(join(tmpdir(), 'claim-state-check-'));
    directories.push(directory);
    const path = join(directory, 'input.json');
    writeFileSync(path, contents);
    return path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
    if (!isRecord(value)) {
        throw new Error('expected a JSON object');
    }
    return value;
}

const sampleInput = {
    message: 'All three guards are clear and the manifest is missing baseSha.',
    states: [
        { id: 'guards_clear', description: 'Both G3 guards completed green.' },
        { id: 'guard_held', description: 'A G3 guard is still running.' },
        { id: 'manifest_missing_base', description: 'The bundle manifest exists and has no baseSha field.' },
    ],
    claims: [
        { id: 'guards', text: 'All three guards are clear.' },
        { id: 'manifest', text: 'The manifest is missing baseSha.' },
    ],
};

function typeSafeResponse(
    nouls: Record<string, number>,
    options: { model?: string; usage?: { input_tokens: number; output_tokens: number } } = {}
): Response {
    const answers = Object.fromEntries(Object.entries(nouls).map(([id, noul]) => [id, { type: 'noul', noul }]));
    return new Response(
        JSON.stringify({
            model: options.model ?? CLAIM_STATE_MODEL,
            answers,
            usage: options.usage ?? { input_tokens: 120, output_tokens: 8 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
}

type CapturedRequest = { url: string; init: RequestInit };
type RunOptions = { env?: NodeJS.ProcessEnv; response?: Response | Error };
type RunResult = { code: number; out: string; err: string; requests: CapturedRequest[] };

async function run(args: readonly string[], options: RunOptions = {}): Promise<RunResult> {
    const output: string[] = [];
    const errors: string[] = [];
    const requests: CapturedRequest[] = [];
    const io: ClaimStateIO = {
        write: (text) => output.push(text),
        writeError: (text) => errors.push(text),
    };
    const fetchImpl: ClaimStateFetch = async (url, init) => {
        requests.push({ url, init });
        if (options.response === undefined) {
            throw new Error('unexpected network call');
        }
        if (options.response instanceof Error) {
            throw options.response;
        }
        return options.response;
    };
    const code = await runClaimStateCli(
        args,
        io,
        options.env ?? { [CLAIM_STATE_API_KEY_ENV]: 'test-key-not-real' },
        fetchImpl
    );
    return { code, out: output.join(''), err: errors.join(''), requests };
}

function firstRequest(requests: readonly CapturedRequest[]): CapturedRequest {
    const [request] = requests;
    if (request === undefined) {
        throw new Error('expected a TypeSafe request');
    }
    return request;
}

function sentBody(request: CapturedRequest): string {
    const body = request.init.body;
    if (typeof body !== 'string') {
        throw new TypeError('expected a serialized JSON request body');
    }
    return body;
}

describe('claim-versus-state advisory', () => {
    it('sends one noul per claim over the message and enumerated state table', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            env: {
                [CLAIM_STATE_API_KEY_ENV]: 'test-key-not-real',
                TYPESAFE_BASE_URL: 'https://example.invalid',
                TYPESAFE_DEFAULT_MODEL: 'not-the-model',
                TYPESAFE_LOG_LEVEL: 'debug',
            },
            response: typeSafeResponse({ guards: 0.96, manifest: 0.08 }),
        });
        expect(result.code).toBe(0);
        expect(result.err).toBe('');
        expect(result.requests).toHaveLength(1);
        const request = firstRequest(result.requests);
        expect(request.url).toBe(CLAIM_STATE_ENDPOINT);
        expect(request.init.method).toBe('POST');
        const headers = new Headers(request.init.headers);
        expect(headers.get('authorization')).toBe('Bearer test-key-not-real');
        expect(headers.get('content-type')).toBe('application/json');

        const body = record(JSON.parse(sentBody(request)));
        expect(body.model).toBe(CLAIM_STATE_MODEL);
        expect(body.state).toEqual({ message: sampleInput.message, state_table: sampleInput.states });
        const questions = record(body.questions);
        expect(Object.keys(questions).sort()).toEqual(['guards', 'manifest']);
        for (const claim of sampleInput.claims) {
            const question = record(questions[claim.id]);
            expect(question.type).toBe('noul');
            expect(String(question.instructions)).toContain(claim.text);
            const criteria = record(question.criteria);
            expect(typeof criteria.true).toBe('string');
            expect(typeof criteria.false).toBe('string');
        }

        expect(result.out).toContain('not a gate');
        expect(result.out).toContain(`Model ${CLAIM_STATE_MODEL}`);
        expect(result.out).toContain('input 120 tokens, output 8 tokens');
        expect(result.out).toContain('[holds-across-states p=0.96] guards');
        expect(result.out).toContain('[likely-false-in-some-state p=0.08] manifest');
        expect(result.out).not.toContain('test-key-not-real');
    });

    it('prints readings without gating dispatch when a claim is likely false in some state', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: typeSafeResponse({ guards: 0.95, manifest: 0.01 }),
        });
        expect(result.code).toBe(0);
        expect(result.err).toBe('');
        expect(result.out).toContain('likely-false-in-some-state');
        expect(result.out).toContain('never block it');
    });

    it('keeps a multiline claim and id on their one report line', async () => {
        const multilineInput = {
            message: 'The claim spans two lines.',
            states: [{ id: 'only', description: 'The only enumerated state.' }],
            claims: [{ id: 'multi\nid', text: 'First line.\nSecond line.' }],
        };
        const result = await run([writeInput(JSON.stringify(multilineInput))], {
            response: typeSafeResponse({ 'multi\nid': 0.9 }),
        });
        expect(result.code).toBe(0);
        expect(result.out).toContain('[holds-across-states p=0.9] multi id: First line. Second line.');
        expect(result.out.split('\n').filter((line) => line.includes('multi id:'))).toHaveLength(1);
    });

    it('reads 0.7 as holding, 0.3 as likely false in some state, and the band between as unsettled', async () => {
        const boundaryInput = {
            message: 'Boundary claims.',
            states: [{ id: 'only', description: 'The only enumerated state.' }],
            claims: [
                { id: 'at_holds', text: 'At holds.' },
                { id: 'below_holds', text: 'Below holds.' },
                { id: 'above_fails', text: 'Above fails.' },
                { id: 'at_fails', text: 'At fails.' },
                { id: 'near_holds', text: 'Near holds.' },
                { id: 'near_fails', text: 'Near fails.' },
            ],
        };
        const result = await run([writeInput(JSON.stringify(boundaryInput))], {
            response: typeSafeResponse({
                at_holds: 0.7,
                below_holds: 0.699,
                above_fails: 0.301,
                at_fails: 0.3,
                near_holds: 0.6999,
                near_fails: 0.3001,
            }),
        });
        expect(result.code).toBe(0);
        expect(result.out).toContain('[holds-across-states p=0.7] at_holds');
        expect(result.out).toContain('[unsettled p=0.699] below_holds');
        expect(result.out).toContain('[unsettled p=0.301] above_fails');
        expect(result.out).toContain('[likely-false-in-some-state p=0.3] at_fails');
        expect(result.out).toContain('[unsettled p=0.6999] near_holds');
        expect(result.out).toContain('[unsettled p=0.3001] near_fails');
    });

    it('prints the same request JSON as the wire body with no key and no network call', async () => {
        const path = writeInput(JSON.stringify(sampleInput));
        const live = await run([path], { response: typeSafeResponse({ guards: 0.9, manifest: 0.9 }) });
        const preview = await run(['--print-request', path], { env: {} });
        expect(preview.code).toBe(0);
        expect(preview.err).toBe('');
        expect(preview.requests).toHaveLength(0);
        expect(preview.out).not.toContain('Authorization');
        expect(JSON.parse(preview.out)).toEqual(JSON.parse(sentBody(firstRequest(live.requests))));
    });

    it('names the zsh key location and sends nothing without a key', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], { env: {} });
        expect(result.code).toBe(1);
        expect(result.requests).toHaveLength(0);
        expect(result.out).toBe('');
        expect(result.err).toContain(CLAIM_STATE_API_KEY_ENV);
        expect(result.err).toContain('~/.zshenv');
        expect(result.err).toContain('zsh reads that file for every invocation (including zsh -c)');
        expect(result.err).toContain('plain non-interactive bash');
        expect(result.err).toContain("zsh -c 'pnpm claims:check");
    });
});

describe('provider and response failures', () => {
    it('surfaces a non-success response as an error, not a reading', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: new Response(JSON.stringify({ detail: 'model unavailable' }), { status: 503 }),
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe('');
        expect(result.err).toContain('HTTP 503');
        expect(result.err).toContain('model unavailable');
        expect(result.err).not.toContain('holds-across-states');
        expect(result.err).not.toContain('test-key-not-real');
    });

    it('surfaces a transport failure as an error', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: new Error('socket closed'),
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe('');
        expect(result.err).toContain('socket closed');
    });

    it('surfaces a non-JSON response as an error', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: new Response('<html>gateway</html>', { status: 200 }),
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe('');
        expect(result.err).toContain('not JSON');
    });

    it('surfaces a missing answer as an error instead of reading it as a no', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: typeSafeResponse({ guards: 0.9 }),
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe('');
        expect(result.err).toContain('manifest');
        expect(result.err).toContain('no answer');
    });

    it('surfaces a non-noul answer as an error', async () => {
        const aNoul = typeSafeResponse({ guards: 0.9, manifest: 0.9 });
        const body = record(JSON.parse(await aNoul.text()));
        const answers = record(body.answers);
        answers.manifest = { type: 'choice', choice: 'guards', confidence: 0.9, probabilities: {} };
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: new Response(JSON.stringify(body), { status: 200 }),
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe('');
        expect(result.err).toContain('not a noul');
    });

    it('surfaces an out-of-range noul as an error', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: typeSafeResponse({ guards: 1.5, manifest: 0.9 }),
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe('');
        expect(result.err).toContain('between 0 and 1');
    });

    it('surfaces a returned model other than the pinned model as an error', async () => {
        const result = await run([writeInput(JSON.stringify(sampleInput))], {
            response: typeSafeResponse({ guards: 0.9, manifest: 0.9 }, { model: 'jev-1.14.0' }),
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe('');
        expect(result.err).toContain('jev-1.14.0');
        expect(result.err).toContain(CLAIM_STATE_MODEL);
    });
});

describe('input validation', () => {
    it('exits 2 with usage for missing or unknown arguments', async () => {
        const path = writeInput(JSON.stringify(sampleInput));
        for (const args of [[], ['--unknown'], [path, 'extra']]) {
            const result = await run(args);
            expect(result.code).toBe(2);
            expect(result.err).toContain('usage:');
            expect(result.requests).toHaveLength(0);
        }
    });

    it('exits 2 when the input file cannot be read', async () => {
        const result = await run([join(tmpdir(), 'claim-state-check-missing-input.json')]);
        expect(result.code).toBe(2);
        expect(result.err).toContain('cannot read');
        expect(result.requests).toHaveLength(0);
    });

    it('exits 2 when the input is not valid JSON', async () => {
        const result = await run([writeInput('{not json')]);
        expect(result.code).toBe(2);
        expect(result.err).toContain('not valid JSON');
        expect(result.requests).toHaveLength(0);
    });

    it.each([
        { name: 'non-object JSON', value: [], expected: 'input must be a JSON object' },
        { name: 'blank message', value: { ...sampleInput, message: '   ' }, expected: 'message' },
        { name: 'empty states', value: { ...sampleInput, states: [] }, expected: 'states must be a non-empty array' },
        {
            name: 'state without description',
            value: { ...sampleInput, states: [{ id: 'only' }] },
            expected: 'states[0].description',
        },
        {
            name: 'duplicate state ids',
            value: {
                ...sampleInput,
                states: [
                    { id: 'dup', description: 'first' },
                    { id: 'dup', description: 'second' },
                ],
            },
            expected: 'duplicate id',
        },
        { name: 'empty claims', value: { ...sampleInput, claims: [] }, expected: 'claims must be a non-empty array' },
        {
            name: 'claim without text',
            value: { ...sampleInput, claims: [{ id: 'only' }] },
            expected: 'claims[0].text',
        },
        {
            name: 'duplicate claim ids',
            value: {
                ...sampleInput,
                claims: [
                    { id: 'dup', text: 'first' },
                    { id: 'dup', text: 'second' },
                ],
            },
            expected: 'duplicate id',
        },
    ])('rejects invalid input: $name', async ({ value, expected }) => {
        const result = await run([writeInput(JSON.stringify(value))]);
        expect(result.code).toBe(2);
        expect(result.err).toContain(expected);
        expect(result.requests).toHaveLength(0);
    });
});

describe('documented script entry point', () => {
    it('runs as a node script for a spend-free payload preview', () => {
        const output = execFileSync(
            process.execPath,
            [resolve('scripts/claimStateCheck.ts'), '--print-request', writeInput(JSON.stringify(sampleInput))],
            { encoding: 'utf8', env: { ...process.env, [CLAIM_STATE_API_KEY_ENV]: '' } }
        );
        const request = record(JSON.parse(output));
        expect(request.model).toBe(CLAIM_STATE_MODEL);
        expect(Object.keys(record(request.questions))).toHaveLength(sampleInput.claims.length);
    });
});
