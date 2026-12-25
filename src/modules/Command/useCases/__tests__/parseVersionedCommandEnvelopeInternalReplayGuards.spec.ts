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

type GuardedTrackAction =
    | Extract<AppAction, { type: 'foldTrack' }>
    | Extract<AppAction, { type: 'hideTrack' }>
    | Extract<AppAction, { type: 'setTrackHeight' }>
    | Extract<AppAction, { type: 'setTrackNotes' }>;

const INTERNAL_REPLAY_GUARD_REASON = 'Command arguments may not include internal replay guards';
const BASE_REVISION = 'revision-1';

const CASES: ReadonlyArray<{
    name: string;
    operation: GuardedTrackAction['type'];
    guardKey: string;
    control: GuardedTrackAction;
    guarded: GuardedTrackAction;
}> = [
    {
        name: 'foldTrack.expectedFolded',
        operation: 'foldTrack',
        guardKey: 'expectedFolded',
        control: { type: 'foldTrack', payload: { trackId: 'track-1', folded: true } },
        guarded: { type: 'foldTrack', payload: { trackId: 'track-1', folded: true, expectedFolded: false } },
    },
    {
        name: 'hideTrack.expectedHidden',
        operation: 'hideTrack',
        guardKey: 'expectedHidden',
        control: { type: 'hideTrack', payload: { trackId: 'master', hidden: true } },
        guarded: { type: 'hideTrack', payload: { trackId: 'master', hidden: true, expectedHidden: false } },
    },
    {
        name: 'setTrackHeight.expectedHeight',
        operation: 'setTrackHeight',
        guardKey: 'expectedHeight',
        control: { type: 'setTrackHeight', payload: { trackId: 'track-1', height: 120 } },
        guarded: { type: 'setTrackHeight', payload: { trackId: 'track-1', height: 120, expectedHeight: 80 } },
    },
    {
        name: 'setTrackNotes.expectedNotes',
        operation: 'setTrackNotes',
        guardKey: 'expectedNotes',
        control: { type: 'setTrackNotes', payload: { trackId: 'track-1', notes: 'updated' } },
        guarded: { type: 'setTrackNotes', payload: { trackId: 'track-1', notes: 'updated', expectedNotes: 'live' } },
    },
];

function serializeCommand(action: GuardedTrackAction): string {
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

function serializeBatchWithReplacedCommand(control: GuardedTrackAction, guarded: GuardedTrackAction): string {
    const compiled = compileVersionedCommandBatchEnvelope({
        baseRevision: BASE_REVISION,
        batchId: `batch-${control.type}`,
        commands: [serializeCommand(control)],
        intent: `Execute ${control.type}`,
        mode: 'preview',
        projectId: 'project-1',
        runId: `run-${control.type}`,
    });
    const parsed = JSON.parse(compiled.serialized) as { commands: unknown[] };
    const replacement = JSON.parse(serializeCommand(guarded)) as { commandId: string };
    const original = parsed.commands[0] as { commandId: string };
    replacement.commandId = original.commandId;
    parsed.commands[0] = replacement;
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
});
