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

/**
 * A delete or duplicate draws fresh ids for the clips it creates, so it has no executable descriptor (#8043)
 * and only the action batch route runs it; an insert or meter change runs through the envelope.
 */
const throughActionBatch = (actions: AppAction[]) => executeAppActionBatch(actions);
const throughEnvelope = (actions: AppAction[]) => runThroughEnvelope(actions, 'route');

function seedProject(options: { locked?: boolean; frozen?: boolean; tailClip?: boolean } = {}): void {
    const clips = [
        ClipDummy.create({
            id: 'clip-1',
            trackId: 'track-1',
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
            TrackDummy.create({ id: 'track-1', kind: 'midi', frozen: options.frozen ?? false, clips }),
        ],
        selectedTrackId: null,
        ghostClips: [],
    });
    flushAutomergeStorageWrites();
}

const DELETE: AppAction = { type: 'deleteTime', payload: { startBeat: 8, endBeat: 16 } };
const INSERT: AppAction = { type: 'insertTime', payload: { atBeat: 8, durationBeats: 4 } };
const DUPLICATE: AppAction = { type: 'duplicateTimeRange', payload: { startBeat: 8, endBeat: 16 } };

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

    it.each([
        ['delete', DELETE],
        ['duplicate', DUPLICATE],
    ])('is refused by the versioned envelope route for a %s, writing nothing', async (_name, action) => {
        await expect(runThroughEnvelope([structuredClone(action)], 'refused')).rejects.toThrow(NOT_DETERMINISTIC);
        expect(clipEnd('clip-1')).toBe(32);
    });

    it('commits a delete of eight beats, closing the gap so the clip ends eight beats earlier', async () => {
        const result = await executeAppActionBatch([DELETE]);

        expect(result).toMatchObject({ status: 'committed' });
        expect(projectEnd()).toBe(24);
    });

    it('commits an insert of four beats, moving the end of the clip four beats later', async () => {
        const result = await runThroughEnvelope([INSERT], 'insert');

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

    it('refuses two inserts in one envelope batch as a singleton, writing nothing', async () => {
        const result = await runThroughEnvelope([INSERT, structuredClone(INSERT)], 'singleton');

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
    ] as const)('refuses %s, writing nothing', async (_name, action, fragment) => {
        const result = await executeAppActionBatch([structuredClone(action)]);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain(fragment);
        expect(clipEnd('clip-1')).toBe(32);
    });

    it('refuses a zero-length insert, writing nothing', async () => {
        const result = await runThroughEnvelope(
            [{ type: 'insertTime', payload: { atBeat: 8, durationBeats: 0 } }],
            'range'
        );

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('longer than zero');
        expect(clipEnd('clip-1')).toBe(32);
    });

    it('cannot compile an insert before beat 0, whose scope starts before the project does', async () => {
        await expect(
            runThroughEnvelope([{ type: 'insertTime', payload: { atBeat: -1, durationBeats: 4 } }], 'before-zero')
        ).rejects.toThrow('Command batch scope is malformed');
        expect(clipEnd('clip-1')).toBe(32);
    });

    it('refuses an insert before beat 0 in the handler when a batch reaches it without the envelope scope', async () => {
        const result = await executeAppActionBatch([{ type: 'insertTime', payload: { atBeat: -1, durationBeats: 4 } }]);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('before beat 0');
        expect(clipEnd('clip-1')).toBe(32);
    });

    it.each([
        ['delete', DELETE, throughActionBatch],
        ['insert', INSERT, throughEnvelope],
        ['duplicate', DUPLICATE, throughActionBatch],
    ])('refuses a %s that would move a locked clip', async (_name, action, run) => {
        seedProject({ locked: true });

        const result = await run([structuredClone(action)]);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('is locked');
        expect(clipEnd('clip-1')).toBe(32);
    });

    it.each([
        ['delete', DELETE, throughActionBatch],
        ['insert', INSERT, throughEnvelope],
        ['duplicate', DUPLICATE, throughActionBatch],
    ])('refuses a %s that would move a clip on a frozen track', async (_name, action, run) => {
        seedProject({ frozen: true });

        const result = await run([structuredClone(action)]);

        expect(result).toMatchObject({ status: 'conflicted' });
        expect(JSON.stringify(result)).toContain('is frozen');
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
