import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import {
    isValidAutomationTimeStateRestorePlan,
    prepareAutomationTimeOperation,
    prepareAutomationTimeStateRestore,
} from '#/modules/Automation/useCases';
import { clearHandlerRegistry, registerHandlerMap } from '#/modules/Command/stores';
import {
    clearUndoHistory,
    executeAppActionBatch,
    commandBatchPreflightPort,
    commandProjectRevisionPort,
    configureCommandBatchIdempotency,
    compileVersionedCommandBatchEnvelope,
    executeVersionedCommandBatchEnvelope,
    isExecutableAppActionType,
    issueCommandApprovalBinding,
    migrateLegacyAppActionToVersionedCommandEnvelope,
    resetActionReplayAuthority,
    serializeVersionedCommandEnvelope,
    setActionHistoryMetadataPort,
} from '#/modules/Command/useCases';
import {
    captureProjectRevision,
    createCrdtDoc,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    resetCrdtProjectAuthority,
} from '#/modules/CrdtDocument/useCases';
import { midiStore } from '#/modules/MIDI/stores';
import {
    isValidMidiTimeStateRestorePlan,
    prepareMidiGlobalTimeTransaction,
    prepareMidiTimeStateRestore,
} from '#/modules/MIDI/useCases';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    getTransportHandlers,
    isValidTimelineMapStateRestorePlan,
    prepareTimelineMapStateRestore,
    prepareTimelineMapTimeOperation,
} from '#/modules/Transport/useCases';
import { type AppAction } from '#/utils/handlerContract';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { TrackDummy } from '../../../__tests__/TrackDummy';
import { trackStore } from '../../../stores/trackStore';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { setTimeOperationDependencies } from '../../../useCases/timeOperations/timeOperationDependencies';

const noActionHistoryMetadataPort = {
    record: () => [],
    markReverted: () => ({ status: 'unavailable' as const }),
    clear: () => undefined,
};

const NOT_DETERMINISTIC = 'Command operation is not deterministic at the serialized boundary';

function clipEnd(clipId: string): number | undefined {
    return trackStore.value?.tracks.flatMap((track) => track.clips).find((clip) => clip.id === clipId)?.endBeat;
}

function projectEnd(): number {
    const ends = (trackStore.value?.tracks ?? []).flatMap((track) => track.clips.map((clip) => clip.endBeat));
    return Math.max(...ends);
}

const SEED_NOTES = [
    { id: 'note-early', pitch: 67, startBeat: 1, duration: 1, velocity: 80 },
    { id: 'note-long', pitch: 60, startBeat: 4, duration: 16, velocity: 100 },
    { id: 'note-late', pitch: 64, startBeat: 20, duration: 4, velocity: 90 },
] as const;

function createdClipIds(): string[] {
    const clips = (trackStore.value?.tracks ?? []).flatMap((track) => track.clips);
    const ids = clips.map((clip) => clip.id);
    return ids.filter((id) => id !== 'clip-1').toSorted();
}

function noteIds(): string[] {
    const state = midiStore.value;
    if (state === null) {
        throw new Error('Expected seeded MIDI state');
    }
    const ids = Object.values(state.notesByClipId).flatMap((notes) => notes.map((note) => note.id));
    return ids.toSorted();
}

function installEnvelopePorts(key: string, baseRevision: string): void {
    commandProjectRevisionPort.setProvider(() => baseRevision);
    commandBatchPreflightPort.setProvider(({ targetIds }) => ({
        audioGraphValid: true,
        availableAssetHashes: [],
        availableAudioBufferIds: [],
        lockedRanges: [],
        projectId: `project-${key}`,
        projectInvariantsValid: true,
        targetFingerprints: Object.fromEntries(targetIds.map((targetId) => [targetId, `present:${targetId}`])),
    }));
}

/** One serialized command, compiled into two batch envelopes for two runs of the same edit. */
function serializeTimeEditCommand(action: AppAction, baseRevision: string): string {
    return serializeVersionedCommandEnvelope(
        migrateLegacyAppActionToVersionedCommandEnvelope({ action, normalizedProjectRevision: baseRevision })
    );
}

function timeEditBatchRunner(
    commands: readonly string[],
    key: string,
    baseRevision: string
): () => Promise<Awaited<ReturnType<typeof executeVersionedCommandBatchEnvelope>>> {
    installEnvelopePorts(key, baseRevision);
    const batch = compileVersionedCommandBatchEnvelope({
        baseRevision,
        batchId: `batch-${key}`,
        commands,
        intent: 'Edit time',
        mode: 'commit',
        projectId: `project-${key}`,
        runId: `run-${key}`,
    });
    return () => {
        installEnvelopePorts(key, baseRevision);
        return executeVersionedCommandBatchEnvelope({
            approvalBinding: issueCommandApprovalBinding({
                authority: batch.authority,
                serialized: batch.serialized,
                validate: () => ({ status: 'valid' }),
            }),
            authority: batch.authority,
            serialized: batch.serialized,
        });
    };
}

function resetToSeededProject(): void {
    clearUndoHistory();
    resetActionReplayAuthority();
    resetCrdtProjectAuthority('time edit envelope replay');
    removeCrdtDoc('root');
    createCrdtDoc('root');
    registerCrdtStorageRuntime();
    seedProject({ withNotes: true });
}

async function runThroughEnvelope(actions: AppAction[], key: string) {
    const baseRevision = captureProjectRevision();
    commandProjectRevisionPort.setProvider(() => baseRevision);
    commandBatchPreflightPort.setProvider(({ targetIds }) => ({
        audioGraphValid: true,
        availableAssetHashes: [],
        availableAudioBufferIds: [],
        lockedRanges: [],
        projectId: `project-${key}`,
        projectInvariantsValid: true,
        targetFingerprints: Object.fromEntries(targetIds.map((targetId) => [targetId, `present:${targetId}`])),
    }));
    const commands = actions.map((action) =>
        serializeVersionedCommandEnvelope(
            migrateLegacyAppActionToVersionedCommandEnvelope({ action, normalizedProjectRevision: baseRevision })
        )
    );
    const batch = compileVersionedCommandBatchEnvelope({
        baseRevision,
        batchId: `batch-${key}`,
        commands,
        intent: 'Edit time',
        mode: 'commit',
        projectId: `project-${key}`,
        runId: `run-${key}`,
    });
    return executeVersionedCommandBatchEnvelope({
        approvalBinding: issueCommandApprovalBinding({
            authority: batch.authority,
            serialized: batch.serialized,
            validate: () => ({ status: 'valid' }),
        }),
        authority: batch.authority,
        serialized: batch.serialized,
    });
}

function seedProject(
    options: { locked?: boolean; frozen?: boolean; tailClip?: boolean; withNotes?: boolean } = {}
): void {
    const clips = [
        ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
            name: 'Protected Clip',
            type: 'midi',
            startBeat: 0,
            endBeat: 32,
            locked: options.locked ?? false,
            audioBufferId: undefined,
        }),
    ];
    if (options.tailClip) {
        clips.push(
            ClipDummy.create({
                id: 'clip-tail',
                trackId: 'track-1',
                name: 'Tail Clip',
                type: 'midi',
                startBeat: 40,
                endBeat: 56,
                audioBufferId: undefined,
            })
        );
    }
    trackStore.set({
        tracks: [
            TrackDummy.create({ id: 'master', name: 'Master', kind: 'master' }),
            TrackDummy.create({ id: 'track-1', name: 'MIDI 1', kind: 'midi', frozen: options.frozen ?? false, clips }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    midiStore.set({
        notesByClipId: options.withNotes ? { 'clip-1': structuredClone([...SEED_NOTES]) } : {},
        ccByClipId: {},
        pitchBendByClipId: {},
        migratedAbsoluteNoteClipIds: options.withNotes ? ['clip-1'] : [],
    });
    flushAutomergeStorageWrites();
}

const DELETE: AppAction = { type: 'deleteTime', payload: { startBeat: 8, endBeat: 16 } };
const INSERT: AppAction = { type: 'insertTime', payload: { atBeat: 8, durationBeats: 4 } };
const DUPLICATE: AppAction = { type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 16 } };
const DUPLICATE_WHOLE: AppAction = { type: 'duplicateTimeRange', payload: { startBeat: 0, endBeat: 32 } };

describe('global time edits through the versioned envelope and action batch routes', () => {
    beforeEach(() => {
        Container.clear();
        vi.stubGlobal('navigator', {
            ...navigator,
            locks: {
                request: (_name: string, _options: LockOptions, task: () => unknown) => Promise.resolve(task()),
            },
        });
        configureCommandBatchIdempotency({ canExecute: () => true });
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('time edit envelope route');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        clearHandlerRegistry();
        registerHandlerMap(getArrangementHandlers());
        registerHandlerMap(getTransportHandlers());
        setTimeOperationDependencies({
            savedRestorePlanValidators: {
                automation: isValidAutomationTimeStateRestorePlan,
                midi: isValidMidiTimeStateRestorePlan,
                timelineMap: isValidTimelineMapStateRestorePlan,
            },
            prepareAutomationTimeOperation,
            prepareAutomationTimeStateRestore,
            prepareMidiGlobalTimeTransaction,
            prepareMidiTimeStateRestore,
            prepareTimelineMapTimeOperation,
            prepareTimelineMapStateRestore,
        });
        clearUndoHistory();
        resetActionReplayAuthority();
        fillActionDispatchRegisteredPorts();
        setActionHistoryMetadataPort(noActionHistoryMetadataPort);
        seedProject();
    });

    afterEach(() => {
        localStorage.removeItem('sourdaw:command-batch-idempotency:v1');
        vi.unstubAllGlobals();
        clearUndoHistory();
        resetActionReplayAuthority();
        clearHandlerRegistry();
        trackStore.set({ tracks: [], selectedTrackId: null, ghostClips: [] });
        flushAutomergeStorageWrites();
        removeCrdtDoc('root');
        configureAutomergeStoragePort(null);
        Container.clear();
    });

    // An insert still draws fresh ids for what it creates, so it has no executable descriptor (#8080)
    // and only the action batch route runs it; a meter change or a pinned delete/duplicate runs through
    // the envelope.
    it('has no executable descriptor for insert and is refused by the versioned envelope route', async () => {
        expect(isExecutableAppActionType(INSERT.type)).toBe(false);
        await expect(runThroughEnvelope([structuredClone(INSERT)], 'refused')).rejects.toThrow(NOT_DETERMINISTIC);
        expect(clipEnd('clip-1')).toBe(32);
    });

    it.each([
        ['delete', DELETE],
        ['duplicate', DUPLICATE],
    ])('has an executable descriptor for %s', (_name, action) => {
        expect(isExecutableAppActionType(action.type)).toBe(true);
    });

    describe('replaying a prepared time edit on an identical project', () => {
        it.each([
            ['delete', DELETE],
            ['duplicate', DUPLICATE_WHOLE],
        ] as const)('creates the same clip and note ids on replay for a %s time edit', async (_name, action) => {
            seedProject({ withNotes: true });
            const baseRevision = captureProjectRevision();
            const command = serializeTimeEditCommand(structuredClone(action), baseRevision);
            const firstRun = timeEditBatchRunner([command], `replay-first-${_name}`, baseRevision);
            const secondRun = timeEditBatchRunner([command], `replay-second-${_name}`, baseRevision);
            const seededNotes = noteIds();

            expect(await firstRun()).toMatchObject({ status: 'committed' });
            const firstClips = createdClipIds();
            const firstNotes = noteIds();

            resetToSeededProject();
            expect(await secondRun()).toMatchObject({ status: 'committed' });
            const secondClips = createdClipIds();
            const secondNotes = noteIds();

            expect(firstClips).toHaveLength(1);
            expect(secondClips).toEqual(firstClips);
            expect(firstNotes).not.toEqual(seededNotes);
            expect(secondNotes).toEqual(firstNotes);
        });
    });

    it('commits a delete of eight beats, closing the gap so the clip ends eight beats earlier', async () => {
        const result = await executeAppActionBatch([DELETE]);

        expect(result).toMatchObject({ status: 'committed' });
        expect(projectEnd()).toBe(24);
    });

    it('commits an insert of four beats, moving the end of the clip four beats later', async () => {
        const result = await executeAppActionBatch([INSERT]);

        expect(result).toMatchObject({ status: 'committed' });
        expect(projectEnd()).toBe(36);
    });

    it('commits a duplicate of eight beats, moving the end of the project eight beats later', async () => {
        const result = await executeAppActionBatch([DUPLICATE]);

        expect(result).toMatchObject({ status: 'committed' });
        expect(projectEnd()).toBe(40);
    });

    it.each<[string, AppAction[]]>([
        ['a delete and an insert', [DELETE, INSERT]],
        ['two deletes', [DELETE, { type: 'deleteTime', payload: { startBeat: 20, endBeat: 24 } }]],
        ['a duplicate and a delete', [DUPLICATE, DELETE]],
    ])('refuses %s in one batch as a singleton, writing nothing', async (_name, actions) => {
        const result = await executeAppActionBatch(actions);

        expect(result).toMatchObject({ status: 'rejected' });
        expect(JSON.stringify(result)).toContain('singleton');
        expect(clipEnd('clip-1')).toBe(32);
    });

    it.each([
        ['an empty delete', { type: 'deleteTime', payload: { startBeat: 8, endBeat: 8 } }, 'empty or inverted'],
        ['an inverted delete', { type: 'deleteTime', payload: { startBeat: 16, endBeat: 8 } }, 'empty or inverted'],
        [
            'an empty duplicate',
            { type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 8 } },
            'empty or inverted',
        ],
        ['a zero-length insert', { type: 'insertTime', payload: { atBeat: 8, durationBeats: 0 } }, 'longer than zero'],
        ['an insert before beat 0', { type: 'insertTime', payload: { atBeat: -1, durationBeats: 4 } }, 'before beat 0'],
    ] as const)('refuses %s, writing nothing', async (_name, action, fragment) => {
        const result = await executeAppActionBatch([structuredClone(action)]);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain(fragment);
        expect(clipEnd('clip-1')).toBe(32);
    });

    it.each([
        ['delete', DELETE],
        ['insert', INSERT],
        ['duplicate', DUPLICATE],
    ])('refuses a %s that would move a locked clip', async (_name, action) => {
        seedProject({ locked: true });

        const result = await executeAppActionBatch([structuredClone(action)]);

        expect(result).toMatchObject({
            status: 'conflicted',
            reason: expect.stringContaining(
                'Clip "Protected Clip" on track "MIDI 1" is locked and this edit would move it; unlock the clip first'
            ),
        });
        expect(clipEnd('clip-1')).toBe(32);
    });

    it.each([
        ['delete', DELETE],
        ['insert', INSERT],
        ['duplicate', DUPLICATE],
    ])('refuses a %s that would move a clip on a frozen track', async (_name, action) => {
        seedProject({ frozen: true });

        const result = await executeAppActionBatch([structuredClone(action)]);

        expect(result).toMatchObject({
            status: 'conflicted',
            reason: expect.stringContaining(
                'Track "MIDI 1" is frozen and holds clip "Protected Clip", which this edit would move; unfreeze the track first'
            ),
        });
        expect(clipEnd('clip-1')).toBe(32);
    });

    it('admits an edit that starts after a locked clip ends', async () => {
        seedProject({ locked: true, tailClip: true });

        const result = await executeAppActionBatch([{ type: 'deleteTime', payload: { startBeat: 40, endBeat: 48 } }]);

        expect(result).toMatchObject({ status: 'committed' });
        expect(clipEnd('clip-1')).toBe(32);
        expect(projectEnd()).toBe(48);
    });

    describe('meter changes', () => {
        const ADD: AppAction = { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 4 } };
        const REMOVE: AppAction = { type: 'removeTimeSignatureChange', payload: { beat: 16 } };

        function meterChanges() {
            return timeSignatureMapStore.value?.changes ?? [];
        }

        beforeEach(() => {
            timeSignatureMapStore.set({ changes: [] });
        });

        it('commits a meter change on a bar line and a removal of it', async () => {
            expect(await runThroughEnvelope([ADD], 'meter-add')).toMatchObject({ status: 'committed' });
            expect(meterChanges()).toEqual([{ id: 'ts-16', beat: 16, numerator: 3, denominator: 4 }]);

            expect(await runThroughEnvelope([REMOVE], 'meter-remove')).toMatchObject({ status: 'committed' });
            expect(meterChanges()).toEqual([]);
        });

        it('plans two changes of one batch against each other and commits both', async () => {
            const second: AppAction = {
                type: 'addTimeSignatureChange',
                payload: { beat: 34, numerator: 6, denominator: 8 },
            };

            expect(await runThroughEnvelope([ADD, second], 'meter-two')).toMatchObject({ status: 'committed' });
            expect(meterChanges().map((change) => change.beat)).toEqual([16, 34]);
        });

        it('refuses a second change that is no bar line under the first change of the same batch', async () => {
            const offTheNewBars: AppAction = {
                type: 'addTimeSignatureChange',
                payload: { beat: 32, numerator: 6, denominator: 8 },
            };

            const result = await runThroughEnvelope([ADD, offTheNewBars], 'meter-planned-off-bar');

            expect(result).toMatchObject({ status: 'conflicted' });
            expect(JSON.stringify(result)).toContain('not the start of a bar');
            expect(meterChanges()).toEqual([]);
        });

        it.each([
            [
                'a numerator of 33',
                { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 33, denominator: 4 } },
                'numerator',
            ],
            [
                'a denominator of 3',
                { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 3, denominator: 3 } },
                'denominator',
            ],
            [
                'a change off the bar line',
                { type: 'addTimeSignatureChange', payload: { beat: 17, numerator: 3, denominator: 4 } },
                'not the start of a bar',
            ],
            [
                'the meter already in force',
                { type: 'addTimeSignatureChange', payload: { beat: 16, numerator: 4, denominator: 4 } },
                'already',
            ],
            [
                'a removal with no change there',
                { type: 'removeTimeSignatureChange', payload: { beat: 16 } },
                'no meter change',
            ],
            [
                'a removal of the initial meter',
                { type: 'removeTimeSignatureChange', payload: { beat: 0 } },
                'cannot be removed',
            ],
        ] as const)('refuses %s, writing nothing', async (_name, action, fragment) => {
            const result = await runThroughEnvelope([structuredClone(action)], 'meter-refusal');

            expect(result).toMatchObject({ status: 'conflicted' });
            expect(JSON.stringify(result)).toContain(fragment);
            expect(meterChanges()).toEqual([]);
        });
    });
});
