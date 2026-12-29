import type { ResourceProfile } from '../resourceGuardBudgets.ts';
import {
    parseLintTargetReplacement,
    type LintTargetReplacement,
} from '../resourceGuardLintRecovery.ts';
import { parseTestFilterReplacement } from '../resourceGuardTestFilterRecovery.ts';

export type CliInput = {
    profile: ResourceProfile;
    explicitProfile: boolean;
    maxRssBytes?: number;
    timeoutMs?: number;
    diskReserveBytes?: number;
    requireTarget: boolean;
    showOutput: boolean;
    recover: boolean;
    lintTargetReplacements: LintTargetReplacement[];
    originalCwd?: string;
    testFilterReplacement?: string;
    command: string;
    args: string[];
};

type CliParseState = {
    profile: ResourceProfile;
    explicitProfile: boolean;
    maxRssBytes: number | undefined;
    timeoutMs: number | undefined;
    diskReserveBytes: number | undefined;
    requireTarget: boolean;
    showOutput: boolean;
    recover: boolean;
    originalCwd: string | undefined;
    testFilterReplacement: string | undefined;
    lintTargetReplacements: LintTargetReplacement[];
};

type ConsumedOption = { nextIndex: number };

function initialState(): CliParseState {
    return {
        profile: 'focused',
        explicitProfile: false,
        maxRssBytes: undefined,
        timeoutMs: undefined,
        diskReserveBytes: undefined,
        requireTarget: false,
        showOutput: false,
        recover: false,
        originalCwd: undefined,
        testFilterReplacement: undefined,
        lintTargetReplacements: [],
    };
}

function consumeRecoveryOption(
    args: string[],
    index: number,
    state: CliParseState
): ConsumedOption | undefined {
    const argument = args[index];
    if (argument === '--recover') {
        state.recover = true;
        return { nextIndex: index };
    }
    if (argument === '--replace-lint-target') {
        state.lintTargetReplacements.push(parseLintTargetReplacement(args[index + 1]));
        return { nextIndex: index + 1 };
    }
    if (argument === '--replace-test-filter') {
        if (state.testFilterReplacement !== undefined) {
            throw new Error('--replace-test-filter may be specified only once');
        }
        state.testFilterReplacement = parseTestFilterReplacement(args[index + 1]);
        return { nextIndex: index + 1 };
    }
    if (argument === '--original-cwd') {
        const value = args[index + 1];
        if (value === undefined || value.startsWith('--')) {
            throw new Error('--original-cwd requires a directory');
        }
        if (state.originalCwd !== undefined) {
            throw new Error('--original-cwd may be specified only once');
        }
        state.originalCwd = value;
        return { nextIndex: index + 1 };
    }
    return undefined;
}

function consumeExecutionOption(
    args: string[],
    index: number,
    state: CliParseState
): ConsumedOption | undefined {
    const argument = args[index];
    if (argument === '--profile') {
        const value = args[index + 1];
        if (value !== 'focused' && value !== 'broad' && value !== 'extended') {
            throw new Error('--profile requires focused, broad, or extended');
        }
        state.profile = value;
        state.explicitProfile = true;
        return { nextIndex: index + 1 };
    }
    if (argument === '--require-target') {
        state.requireTarget = true;
        return { nextIndex: index };
    }
    if (argument === '--max-rss-mib') {
        const value = Number(args[index + 1]);
        if (!Number.isInteger(value) || value < 512) {
            throw new Error('--max-rss-mib requires an integer of at least 512');
        }
        state.maxRssBytes = value * 1024 ** 2;
        return { nextIndex: index + 1 };
    }
    if (argument === '--timeout-ms') {
        const value = Number(args[index + 1]);
        if (!Number.isSafeInteger(value) || value < 1_000) {
            throw new Error('--timeout-ms requires an integer of at least 1000');
        }
        state.timeoutMs = value;
        return { nextIndex: index + 1 };
    }
    if (argument === '--disk-reserve-mib') {
        const value = Number(args[index + 1]);
        if (!Number.isSafeInteger(value) || value < 1 || !Number.isSafeInteger(value * 1024 ** 2)) {
            throw new Error('--disk-reserve-mib requires a positive safe integer');
        }
        state.diskReserveBytes = value * 1024 ** 2;
        return { nextIndex: index + 1 };
    }
    if (argument === '--show-output') {
        state.showOutput = true;
        return { nextIndex: index };
    }
    return undefined;
}

function buildCliInput(state: CliParseState, command: string, args: string[]): CliInput {
    const parsed: CliInput = {
        profile: state.profile,
        explicitProfile: state.explicitProfile,
        maxRssBytes: state.maxRssBytes,
        requireTarget: state.requireTarget,
        showOutput: state.showOutput,
        command,
        args,
        recover: state.recover,
        lintTargetReplacements: state.lintTargetReplacements,
        originalCwd: state.originalCwd,
    };
    if (state.timeoutMs !== undefined) {
        parsed.timeoutMs = state.timeoutMs;
    }
    if (state.diskReserveBytes !== undefined) {
        parsed.diskReserveBytes = state.diskReserveBytes;
    }
    if (state.testFilterReplacement !== undefined) {
        parsed.testFilterReplacement = state.testFilterReplacement;
    }
    return parsed;
}

function finishCliParse(args: string[], index: number, state: CliParseState): CliInput {
    const command = args[index];
    if (state.lintTargetReplacements.length > 0 && !state.recover) {
        throw new Error('--replace-lint-target requires --recover');
    }
    if (state.originalCwd !== undefined && !state.recover) {
        throw new Error('--original-cwd requires --recover');
    }
    if (state.testFilterReplacement !== undefined && !state.recover) {
        throw new Error('--replace-test-filter requires --recover');
    }
    if (command === undefined) {
        if (state.recover) {
            return buildCliInput(state, '', []);
        }
        throw new Error('missing command after --');
    }
    return buildCliInput(state, command, args.slice(index + 1));
}

export function parseCliArgs(args: string[]): CliInput {
    const state = initialState();
    let index = 0;
    for (; index < args.length; index += 1) {
        const argument = args[index];
        if (argument === '--') {
            index += 1;
            break;
        }
        const recovery = consumeRecoveryOption(args, index, state);
        if (recovery !== undefined) {
            index = recovery.nextIndex;
            continue;
        }
        const execution = consumeExecutionOption(args, index, state);
        if (execution !== undefined) {
            index = execution.nextIndex;
            continue;
        }
        throw new Error(`unknown option: ${argument ?? ''}`);
    }
    return finishCliParse(args, index, state);
}
