import { parseArgs } from 'node:util';

import { HarnessError } from './harnessError';

export const RUNNER_USAGE = 'Usage: pnpm listen:run <scenario.json> [more.json...] --out <dir outside the checkout>';

export type RunnerArgs = { scenarios: string[]; out: string };

function readRaw(argv: readonly string[]) {
    try {
        return parseArgs({ args: [...argv], allowPositionals: true, options: { out: { type: 'string' } } });
    } catch (error) {
        throw new HarnessError(`${error instanceof Error ? error.message : String(error)}\n${RUNNER_USAGE}`);
    }
}

export function parseRunnerArgs(argv: readonly string[]): RunnerArgs {
    const parsed = readRaw(argv);
    if (parsed.positionals.length === 0) {
        throw new HarnessError(`Expected at least one scenario file.\n${RUNNER_USAGE}`);
    }
    if (parsed.values.out === undefined) {
        throw new HarnessError(`--out is required.\n${RUNNER_USAGE}`);
    }
    return { scenarios: parsed.positionals, out: parsed.values.out };
}

/** Worst outcome wins: a harness failure (2) outranks a failed expectation (1). */
export function worstExitCode(codes: readonly (0 | 1 | 2)[]): 0 | 1 | 2 {
    if (codes.includes(2)) {
        return 2;
    }
    return codes.includes(1) ? 1 : 0;
}
