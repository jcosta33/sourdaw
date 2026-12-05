import { isRecord } from '#/utils/structuralEquality';

import { isPublicCreativeInterpretation } from '../models/CreativeInterpretation';
import { MAX_THREAD_REQUEST_LENGTH, THREAD_CONTEXT_MAX_TURNS, type ThreadCommand } from '../models/ThreadContext';

export const CREATIVE_THREAD_SESSION_KEY = 'sourdaw-creative-thread-session';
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
    if (
        value.name === 'setDeviceParameter' &&
        isIdentifier(args?.deviceId) &&
        isIdentifier(args.paramId) &&
        typeof args.value === 'number' &&
        Number.isFinite(args.value)
    ) {
        command.arguments = { deviceId: args.deviceId, paramId: args.paramId, value: args.value };
    }
    return command;
}

function readOutcome(value: unknown): CreativeThreadOutcome | null {
    if (!isRecord(value)) {
        return null;
    }
    const {
        runId,
        batchId,
        confirmationId,
        receiptId,
        creativeAuthorityId,
        creativeInterpretation,
        request,
        newerTurns,
    } = value;
    if (
        !isIdentifier(runId) ||
        !isIdentifier(batchId) ||
        !isIdentifier(confirmationId) ||
        (receiptId !== null && !isIdentifier(receiptId)) ||
        !isIdentifier(creativeAuthorityId) ||
        !isPublicCreativeInterpretation(creativeInterpretation) ||
        typeof request !== 'string' ||
        request.length > MAX_THREAD_REQUEST_LENGTH ||
        typeof newerTurns !== 'number' ||
        !Number.isInteger(newerTurns) ||
        newerTurns < 0 ||
        newerTurns >= THREAD_CONTEXT_MAX_TURNS ||
        !Array.isArray(value.commands) ||
        value.commands.length > MAX_COMMANDS
    ) {
        return null;
    }
    const commands = value.commands.map(projectSessionCommand);
    if (commands.some((command) => command === null)) {
        return null;
    }
    return {
        runId,
        batchId,
        confirmationId,
        receiptId,
        creativeAuthorityId,
        creativeInterpretation,
        request,
        newerTurns,
        commands: commands.filter((command) => command !== null),
    };
}

export function readCreativeThreadSession(): CreativeThreadMirror | null {
    try {
        const raw = sessionStorage.getItem(CREATIVE_THREAD_SESSION_KEY);
        if (raw === null || raw.length > MAX_RECORD_LENGTH) {
            return null;
        }
        const value: unknown = JSON.parse(raw);
        if (!isRecord(value) || value.version !== 1 || !isRecord(value.scope) || !Array.isArray(value.outcomes)) {
            return null;
        }
        const { projectId, branchId, witness } = value.scope;
        if (
            !isIdentifier(projectId) ||
            !isIdentifier(branchId) ||
            typeof witness !== 'string' ||
            witness.length === 0
        ) {
            return null;
        }
        if (value.outcomes.length > 2) {
            return null;
        }
        const outcomes = value.outcomes.map(readOutcome).filter((outcome) => outcome !== null);
        if (
            outcomes.length !== value.outcomes.length ||
            new Set(outcomes.map(({ receiptId }) => receiptId === null)).size !== outcomes.length
        ) {
            return null;
        }
        return { version: 1, scope: { projectId, branchId, witness }, outcomes };
    } catch {
        return null;
    }
}

export function clearCreativeThreadSession(): void {
    try {
        sessionStorage.removeItem(CREATIVE_THREAD_SESSION_KEY);
    } catch {
        // Chat remains usable when session storage is unavailable.
    }
}

function writeMirror(mirror: CreativeThreadMirror): void {
    try {
        const raw = JSON.stringify(mirror);
        if (raw.length <= MAX_RECORD_LENGTH && mirror.outcomes.length > 0) {
            sessionStorage.setItem(CREATIVE_THREAD_SESSION_KEY, raw);
            return;
        }
    } catch {
        // A refused write must not extend the life of the stale record.
    }
    clearCreativeThreadSession();
}

export function rememberCreativeThreadOutcome(
    scope: CreativeThreadScope,
    outcome: CreativeThreadOutcome,
    priorOutcomes: readonly CreativeThreadOutcome[]
): void {
    const bounded = readOutcome({ ...outcome, commands: outcome.commands.slice(0, MAX_COMMANDS) });
    if (bounded === null) {
        return;
    }
    const others = priorOutcomes.filter(({ receiptId }) => (receiptId === null) !== (bounded.receiptId === null));
    writeMirror({ version: 1, scope, outcomes: [...others, bounded] });
}

export function ageCreativeThreadSession(): void {
    const saved = readCreativeThreadSession();
    if (saved === null) {
        return;
    }
    const outcomes = saved.outcomes
        .map((outcome) => ({ ...outcome, newerTurns: outcome.newerTurns + 1 }))
        .filter(({ newerTurns }) => newerTurns < THREAD_CONTEXT_MAX_TURNS);
    writeMirror({ ...saved, outcomes });
}
