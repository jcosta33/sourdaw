import { isRecord } from '#/utils/structuralEquality';

import { isPublicCreativeInterpretation } from '../models/CreativeInterpretation';
import { MAX_THREAD_REQUEST_LENGTH, THREAD_CONTEXT_MAX_TURNS, type ThreadCommand } from '../models/ThreadContext';

const MAX_RECORD_LENGTH = 16_384;
const MAX_ID_LENGTH = 128;
const MAX_COMMAND_LABEL_LENGTH = 192;
const MAX_COMMANDS = 8;

export type CreativeThreadScope = {
    projectId: string;
    branchId: string;
    witness: string;
};

export type CreativeThreadOutcome = {
    runId: string;
    batchId: string;
    confirmationId: string;
    receiptId: string | null;
    creativeAuthorityId: string;
    creativeInterpretation: string;
    request: string;
    commands: ThreadCommand[];
    newerTurns: number;
};

export type CreativeThreadMirror = {
    version: 1;
    scope: CreativeThreadScope;
    outcomes: CreativeThreadOutcome[];
};

function isIdentifier(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_LENGTH;
}

function readDeviceSetting(args: Record<string, unknown> | undefined): ThreadCommand['arguments'] {
    if (
        !isIdentifier(args?.deviceId) ||
        !isIdentifier(args.paramId) ||
        typeof args.value !== 'number' ||
        !Number.isFinite(args.value)
    ) {
        return undefined;
    }
    return { deviceId: args.deviceId, paramId: args.paramId, value: args.value };
}

/** Keep display hints and scalar device settings. No executable command payload crosses this boundary. */
function projectSessionCommand(value: unknown): ThreadCommand | null {
    if (!isRecord(value) || !isIdentifier(value.name) || typeof value.label !== 'string') {
        return null;
    }
    const command: ThreadCommand = { name: value.name, label: value.label.slice(0, MAX_COMMAND_LABEL_LENGTH) };
    const args = isRecord(value.arguments) ? value.arguments : undefined;
    const owner = value.name === 'addDevice' ? (args?.trackId ?? value.targetTrackId) : value.targetTrackId;
    if (isIdentifier(owner)) {
        command.targetTrackId = owner;
    }
    if (value.name === 'setDeviceParameter') {
        const setting = readDeviceSetting(args);
        if (setting !== undefined) {
            command.arguments = setting;
        }
    }
    return command;
}

function readOutcomeIdentity(value: Record<string, unknown>) {
    const { runId, batchId, confirmationId, receiptId, creativeAuthorityId } = value;
    if (
        !isIdentifier(runId) ||
        !isIdentifier(batchId) ||
        !isIdentifier(confirmationId) ||
        (receiptId !== null && !isIdentifier(receiptId)) ||
        !isIdentifier(creativeAuthorityId)
    ) {
        return null;
    }
    return { runId, batchId, confirmationId, receiptId, creativeAuthorityId };
}

function isRetainedTurnCount(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < THREAD_CONTEXT_MAX_TURNS;
}

function readSessionCommands(value: unknown): ThreadCommand[] | null {
    if (!Array.isArray(value) || value.length > MAX_COMMANDS) {
        return null;
    }
    const commands = value.map(projectSessionCommand).filter((command) => command !== null);
    return commands.length === value.length ? commands : null;
}

function readOutcome(value: unknown): CreativeThreadOutcome | null {
    if (!isRecord(value)) {
        return null;
    }
    const identity = readOutcomeIdentity(value);
    const { creativeInterpretation, request, newerTurns } = value;
    if (
        identity === null ||
        !isPublicCreativeInterpretation(creativeInterpretation) ||
        typeof request !== 'string' ||
        request.length > MAX_THREAD_REQUEST_LENGTH ||
        !isRetainedTurnCount(newerTurns)
    ) {
        return null;
    }
    const commands = readSessionCommands(value.commands);
    if (commands === null) {
        return null;
    }
    return { ...identity, creativeInterpretation, request, newerTurns, commands };
}

function readCreativeThreadScope(value: unknown): CreativeThreadScope | null {
    if (!isRecord(value)) {
        return null;
    }
    const { projectId, branchId, witness } = value;
    if (!isIdentifier(projectId) || !isIdentifier(branchId) || typeof witness !== 'string' || witness.length === 0) {
        return null;
    }
    return { projectId, branchId, witness };
}

export function decodeCreativeThreadMirror(raw: string | null): CreativeThreadMirror | null {
    try {
        if (raw === null || raw.length > MAX_RECORD_LENGTH) {
            return null;
        }
        const value: unknown = JSON.parse(raw);
        if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.outcomes)) {
            return null;
        }
        const scope = readCreativeThreadScope(value.scope);
        if (scope === null || value.outcomes.length > 2) {
            return null;
        }
        const outcomes = value.outcomes.map(readOutcome).filter((outcome) => outcome !== null);
        if (
            outcomes.length !== value.outcomes.length ||
            new Set(outcomes.map(({ receiptId }) => receiptId === null)).size !== outcomes.length
        ) {
            return null;
        }
        return { version: 1, scope, outcomes };
    } catch {
        return null;
    }
}

export function encodeCreativeThreadMirror(mirror: CreativeThreadMirror): string | null {
    if (mirror.outcomes.length === 0) {
        return null;
    }
    const raw = JSON.stringify(mirror);
    return raw.length <= MAX_RECORD_LENGTH ? raw : null;
}

export function withCreativeThreadOutcome(
    scope: CreativeThreadScope,
    outcome: CreativeThreadOutcome,
    priorOutcomes: readonly CreativeThreadOutcome[]
): CreativeThreadMirror | null {
    const bounded = readOutcome({ ...outcome, commands: outcome.commands.slice(0, MAX_COMMANDS) });
    if (bounded === null) {
        return null;
    }
    const others = priorOutcomes.filter(({ receiptId }) => (receiptId === null) !== (bounded.receiptId === null));
    return { version: 1, scope, outcomes: [...others, bounded] };
}

export function ageCreativeThreadMirror(mirror: CreativeThreadMirror): CreativeThreadMirror {
    const outcomes = mirror.outcomes
        .map((outcome) => ({ ...outcome, newerTurns: outcome.newerTurns + 1 }))
        .filter(({ newerTurns }) => newerTurns < THREAD_CONTEXT_MAX_TURNS);
    return { ...mirror, outcomes };
}
