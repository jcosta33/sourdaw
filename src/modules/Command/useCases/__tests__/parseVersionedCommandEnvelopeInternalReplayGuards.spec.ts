import { describe, expect, it } from 'vitest';

import { type AppAction } from '#/utils/handlerContract';

import { compileCommandArgumentMetadata } from '../commandArgumentMetadata';
import { compileVersionedCommandBatchEnvelope } from '../compileVersionedCommandBatchEnvelope';
import { createVersionedCommandEnvelope } from '../createVersionedCommandEnvelope';
import { executeVersionedCommandBatch } from '../executeVersionedCommandBatch';
import { parseVersionedCommandBatchEnvelope } from '../parseVersionedCommandBatchEnvelope';
import { parseVersionedCommandEnvelope } from '../parseVersionedCommandEnvelope';
import { serializeVersionedCommandEnvelope } from '../serializeVersionedCommandEnvelope';
import { validateVersionedCommandArguments } from '../versionedCommandArgumentKeys';

type GuardedAction =
    | Extract<AppAction, { type: 'foldTrack' }>
    | Extract<AppAction, { type: 'hideTrack' }>
    | Extract<AppAction, { type: 'setTrackHeight' }>
    | Extract<AppAction, { type: 'setTrackNotes' }>
    | Extract<AppAction, { type: 'selectTake' }>
    | Extract<AppAction, { type: 'setClipFollowAction' }>;

const INTERNAL_REPLAY_GUARD_REASON = 'Command arguments may not include internal replay guards';
const BASE_REVISION = 'revision-1';

const CASES: ReadonlyArray<{
    name: string;
    operation: GuardedAction['type'];
    control: GuardedAction;
    guarded: GuardedAction;
}> = [
    {
        name: 'foldTrack.expectedFolded',
        operation: 'foldTrack',
        control: { type: 'foldTrack', payload: { trackId: 'track-1', folded: true } },
        guarded: { type: 'foldTrack', payload: { trackId: 'track-1', folded: true, expectedFolded: false } },
    },
    {
        name: 'hideTrack.expectedHidden',
        operation: 'hideTrack',
        control: { type: 'hideTrack', payload: { trackId: 'master', hidden: true } },
        guarded: { type: 'hideTrack', payload: { trackId: 'master', hidden: true, expectedHidden: false } },
    },
    {
        name: 'setTrackHeight.expectedHeight',
        operation: 'setTrackHeight',
        control: { type: 'setTrackHeight', payload: { trackId: 'track-1', height: 120 } },
        guarded: { type: 'setTrackHeight', payload: { trackId: 'track-1', height: 120, expectedHeight: 80 } },
    },
    {
        name: 'setTrackNotes.expectedNotes',
        operation: 'setTrackNotes',
        control: { type: 'setTrackNotes', payload: { trackId: 'track-1', notes: 'updated' } },
        guarded: { type: 'setTrackNotes', payload: { trackId: 'track-1', notes: 'updated', expectedNotes: 'live' } },
    },
    {
        name: 'selectTake.selectedTakeIds',
        operation: 'selectTake',
        control: { type: 'selectTake', payload: { trackId: 'track-1', takeId: 'take-1' } },
        guarded: {
            type: 'selectTake',
            payload: { trackId: 'track-1', takeId: 'take-1', selectedTakeIds: ['take-1', 'take-2'] },
        },
    },
];

function serializeCommand(action: GuardedAction): string {
    const metadata = compileCommandArgumentMetadata(action.payload, action.type);
    const envelope = createVersionedCommandEnvelope({
        action,
        applicationAssignedIds: [],
        availableDeviceVersions: {},
        expectedEffect: action.type,
        normalizedProjectRevision: BASE_REVISION,
        objectReferences: metadata.objectReferences,
        parameterUnits: metadata.parameterUnits,
        reason: `Execute ${action.type}`,
        time: metadata.time,
    });
    return serializeVersionedCommandEnvelope(envelope);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonRecord(serialized: string): Record<string, unknown> {
    const parsed: unknown = JSON.parse(serialized);
    if (!isRecord(parsed)) {
        throw new TypeError('Expected serialized JSON object');
    }
    return parsed;
}

function serializeBatchWithReplacedCommand(control: GuardedAction, guarded: GuardedAction): string {
    const compiled = compileVersionedCommandBatchEnvelope({
        baseRevision: BASE_REVISION,
        batchId: `batch-${control.type}`,
        commands: [serializeCommand(control)],
        intent: `Execute ${control.type}`,
        mode: 'preview',
        projectId: 'project-1',
        runId: `run-${control.type}`,
    });
    const parsed = parseJsonRecord(compiled.serialized);
    const commands = parsed.commands;
    if (!Array.isArray(commands) || commands.length === 0) {
        throw new Error('Expected compiled batch to contain at least one command');
    }
    const original: unknown = commands[0];
    if (!isRecord(original)) {
        throw new TypeError('Expected compiled command to be an object');
    }
    const originalCommandId = original.commandId;
    if (typeof originalCommandId !== 'string') {
        throw new TypeError('Expected compiled command to include a string commandId');
    }
    const replacement = parseJsonRecord(serializeCommand(guarded));
    commands[0] = { ...replacement, commandId: originalCommandId };
    return JSON.stringify(parsed);
}

describe('internal replay guard keys on versioned command envelopes', () => {
    it.each(CASES.map((entry) => [entry.name, entry] as const))(
        'parses the unguarded positive control for %s',
        (_name, entry) => {
            expect(parseVersionedCommandEnvelope(serializeCommand(entry.control)).status).toBe('valid');
        }
    );

    it.each(CASES.map((entry) => [entry.name, entry] as const))(
        'refuses %s in parseVersionedCommandEnvelope',
        (_name, entry) => {
            expect(parseVersionedCommandEnvelope(serializeCommand(entry.guarded))).toEqual({
                status: 'invalid',
                reason: INTERNAL_REPLAY_GUARD_REASON,
            });
        }
    );

    it.each(CASES.map((entry) => [entry.name, entry] as const))(
        'refuses %s in parseVersionedCommandBatchEnvelope',
        (_name, entry) => {
            const batch = serializeBatchWithReplacedCommand(entry.control, entry.guarded);
            expect(parseVersionedCommandBatchEnvelope(batch).status).toBe('invalid');
        }
    );

    it.each(CASES.map((entry) => [entry.name, entry] as const))(
        'rejects %s in executeVersionedCommandBatch without running any action',
        async (_name, entry) => {
            await expect(
                executeVersionedCommandBatch({ commands: [serializeCommand(entry.guarded)] })
            ).resolves.toEqual({
                status: 'rejected',
                reason: INTERNAL_REPLAY_GUARD_REASON,
                actions: [],
            });
        }
    );

    it.each(CASES.map((entry) => [entry.name, entry] as const))(
        'keeps %s valid in validateVersionedCommandArguments for internal undo/redo session replay',
        (_name, entry) => {
            expect(validateVersionedCommandArguments(entry.operation, entry.guarded.payload)).toBe(true);
        }
    );

    it('refuses setClipFollowAction.expectedFollowAction on external command envelopes while keeping it valid for internal replay', () => {
        const guardedFollowAction: GuardedAction = {
            type: 'setClipFollowAction',
            payload: { clipId: 'clip-1', followAction: 'stop', expectedFollowAction: null },
        };

        expect(parseVersionedCommandEnvelope(serializeCommand(guardedFollowAction))).toEqual({
            status: 'invalid',
            reason: INTERNAL_REPLAY_GUARD_REASON,
        });
        expect(validateVersionedCommandArguments('setClipFollowAction', guardedFollowAction.payload)).toBe(true);
    });
});
