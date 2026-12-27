import { parseArgs } from 'node:util';

export class UsageError extends Error {}

export type ListenArgs = {
    input: string;
    out: string;
    reference: string | null;
    referenceCapture: string | null;
    scenario: string | null;
    capture: string | null;
    title: string | null;
};

export const USAGE =
    'Usage: pnpm listen <wav> --out <dir> [--reference <wav>] [--reference-capture <id>] [--scenario <file> --capture <id>] [--title <text>]';

function readRaw(argv: readonly string[]) {
    try {
        return parseArgs({
            args: [...argv],
            allowPositionals: true,
            options: {
                out: { type: 'string' },
                reference: { type: 'string' },
                'reference-capture': { type: 'string' },
                scenario: { type: 'string' },
                capture: { type: 'string' },
                title: { type: 'string' },
            },
        });
    } catch (error) {
        throw new UsageError(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    }
}

export function parseListenArgs(argv: readonly string[]): ListenArgs {
    const { values, positionals } = readRaw(argv);
    const input = positionals[0];
    if (positionals.length !== 1 || input === undefined) {
        throw new UsageError(`Expected exactly one input WAV.\n${USAGE}`);
    }
    if (values.out === undefined) {
        throw new UsageError(`--out is required.\n${USAGE}`);
    }
    if ((values.scenario === undefined) !== (values.capture === undefined)) {
        throw new UsageError(`--scenario and --capture must be given together.\n${USAGE}`);
    }
    return {
        input,
        out: values.out,
        reference: values.reference ?? null,
        referenceCapture: values['reference-capture'] ?? null,
        scenario: values.scenario ?? null,
        capture: values.capture ?? null,
        title: values.title ?? null,
    };
}
