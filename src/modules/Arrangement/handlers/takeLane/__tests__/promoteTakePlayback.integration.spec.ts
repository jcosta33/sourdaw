import * as Automerge from '@automerge/automerge';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { fillActionDispatchRegisteredPorts } from '#/app/__tests__/fillActionDispatchRegisteredPorts';
import { registerProjectSlotProjections } from '#/app/registerProjectSlotProjections';
import { Container } from '#/infra/di/Container';
import {
    configureAutomergeStoragePort,
    flushAutomergeStorageWrites,
} from '#/infra/store/storage/createAutomergeStorage';
import { resolveTrackClipsWithComping } from '#/modules/AudioEngine/useCases';
import { getAudioRenderingHandlers } from '#/modules/AudioRendering/useCases';
import { getAutomationHandlers } from '#/modules/Automation/useCases';
import { clearHandlerRegistry, macroStore, undoHistoryStore } from '#/modules/Command/stores';
import { executeAppAction, redo, registerProductionCommandHandlers, undo } from '#/modules/Command/useCases';
import {
    createCrdtDoc,
    getCrdtDoc,
    getDrumPreviewBranchHandlers,
    projectCrdtToStores,
    registerCrdtStorageRuntime,
    removeCrdtDoc,
    replaceCrdtDocInLineage,
    resetCrdtProjectAuthority,
    setupProjectionBridge,
} from '#/modules/CrdtDocument/useCases';
import { getChordTrackHandlers, getMidiGrooveHandlers, getMidiNoteTransformHandlers } from '#/modules/MIDI/useCases';
import { getProjectHandlers } from '#/modules/Project/useCases';
import { defaultTransportState, tempoMapStore, transportStore } from '#/modules/Transport/stores';
import { getTransportHandlers } from '#/modules/Transport/useCases';
import { getYeastHandlers } from '#/modules/Yeast/useCases';

import { ClipDummy } from '../../../__tests__/ClipDummy';
import { createTrack } from '../../../models/Track';
import { takeLaneStore } from '../../../stores/takeLaneStore';
import { trackStore } from '../../../stores/trackStore';
import { selectTake } from '../../../useCases/comping/selectTake';
import { getArrangementHandlers } from '../../../useCases/getArrangementHandlers';
import { resolveClipsWithComping } from '../../../useCases/resolveComping';

let stopBridge: () => void = () => undefined;

function register() {
    clearHandlerRegistry();
    registerProductionCommandHandlers([
        getArrangementHandlers(),
        getAudioRenderingHandlers(),
        getAutomationHandlers(),
        getDrumPreviewBranchHandlers({ canMutateBranchMetadata: () => true }),
        getChordTrackHandlers(),
        getMidiNoteTransformHandlers(),
        getMidiGrooveHandlers(),
        getProjectHandlers(),
        getTransportHandlers(),
        getYeastHandlers(),
    ]);
}

describe('promote take playback integration (#5147)', () => {
    beforeEach(() => {
        fillActionDispatchRegisteredPorts();
        Container.clear();
        configureAutomergeStoragePort(null);
        resetCrdtProjectAuthority('promote take playback');
        removeCrdtDoc('root');
        createCrdtDoc('root');
        registerCrdtStorageRuntime();
        registerProjectSlotProjections();
        macroStore.set({ macros: [], recording: false, currentRecording: [] });
        tempoMapStore.set({ changes: [] });
        transportStore.set({ ...defaultTransportState, tempo: 120 });

        const clip1 = ClipDummy.create({ id: 'clip-1', trackId: 't1', type: 'audio', startBeat: 0, endBeat: 8 });
        const clip2 = ClipDummy.create({ id: 'clip-2', trackId: 't1', type: 'audio', startBeat: 0, endBeat: 8 });

        trackStore.set({
            tracks: [
                {
                    ...createTrack({ id: 't1', name: 'Audio Track', kind: 'audio' }),
                    clips: [clip1, clip2],
                },
            ],
            selectedTrackId: 't1',
            ghostClips: [],
        });

        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                        { id: 'take-2', clipId: 'clip-2', name: 'Take 2', startBeat: 0, endBeat: 8, selected: false },
                    ],
                    activeCompRegions: [],
                },
            ],
        });

        flushAutomergeStorageWrites();
        stopBridge = setupProjectionBridge();
        projectCrdtToStores({ resetProjections: true });
        register();
    });

    afterEach(() => {
        stopBridge();
        clearHandlerRegistry();
        undoHistoryStore.set({ past: [], future: [] });
        configureAutomergeStoragePort(null);
        removeCrdtDoc('root');
        Container.clear();
    });

    it('Test 1: Empty activeCompRegions — promote chooses playback', async () => {
        const clips = trackStore.value!.tracks[0]!.clips;

        await selectTake('t1', 'take-2');
        expect(resolveClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);
        expect(resolveTrackClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);

        await selectTake('t1', 'take-1');
        expect(resolveClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-1']);
        expect(resolveTrackClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-1']);
    });

    it('Test 2: Existing activeCompRegions take precedence', async () => {
        const clips = trackStore.value!.tracks[0]!.clips;

        await executeAppAction({
            type: 'setCompRegion',
            payload: { trackId: 't1', startBeat: 0, endBeat: 8, takeId: 'take-2' },
        });

        await selectTake('t1', 'take-1');
        const lane = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1');
        const take1 = lane?.takes.find((t) => t.id === 'take-1');
        expect(take1?.selected).toBe(true);

        expect(resolveClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);
        expect(resolveTrackClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);
    });

    it('Test 3: Undo / Redo', async () => {
        const clips = trackStore.value!.tracks[0]!.clips;

        await selectTake('t1', 'take-1');
        await selectTake('t1', 'take-2');
        expect(resolveClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);
        expect(resolveTrackClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);

        await undo();
        const lane = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1');
        const take1 = lane?.takes.find((t) => t.id === 'take-1');
        expect(take1?.selected).toBe(true);
        expect(resolveClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-1']);
        expect(resolveTrackClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-1']);

        await undo();
        const laneAfterUndo2 = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1');
        const take1Sel = laneAfterUndo2?.takes.find((t) => t.id === 'take-1')?.selected;
        const take2Sel = laneAfterUndo2?.takes.find((t) => t.id === 'take-2')?.selected;
        expect(take1Sel).toBe(false);
        expect(take2Sel).toBe(false);
        expect(resolveClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-1', 'clip-2']);
        expect(resolveTrackClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-1', 'clip-2']);

        await redo();
        await redo();
        expect(resolveClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);
        expect(resolveTrackClipsWithComping('t1', clips).map((c) => c.id)).toEqual(['clip-2']);
    });

    it('Test 4: Automerge persistence round-trip', async () => {
        await selectTake('t1', 'take-2');
        flushAutomergeStorageWrites();
        const root = getCrdtDoc('root');
        if (!root) {
            throw new Error('Expected root doc');
        }
        const loaded = Automerge.load(Automerge.save(root));
        replaceCrdtDocInLineage({ id: 'root', doc: loaded });
        projectCrdtToStores({ resetProjections: true });
        register();

        const lane = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1');
        const take2 = lane?.takes.find((t) => t.id === 'take-2');
        expect(take2?.selected).toBe(true);
        const reloadedClips = trackStore.value!.tracks[0]!.clips;
        expect(resolveClipsWithComping('t1', reloadedClips).map((c) => c.id)).toEqual(['clip-2']);
        expect(resolveTrackClipsWithComping('t1', reloadedClips).map((c) => c.id)).toEqual(['clip-2']);
    });

    it('Test 5: splitClip on a promoted audio pass preserves both fragments without baking baseGapAudioSources', async () => {
        takeLaneStore.set({
            lanes: [
                {
                    id: 'lane-1',
                    trackId: 't1',
                    takes: [
                        { id: 'take-1', clipId: 'clip-1', name: 'Take 1', startBeat: 0, endBeat: 8, selected: false },
                        {
                            id: 'take-2',
                            clipId: 'clip-2',
                            name: 'Take 2',
                            startBeat: 0,
                            endBeat: 8,
                            sourceOffsetBeats: 4,
                            selected: false,
                        },
                    ],
                    activeCompRegions: [],
                },
            ],
        });
        flushAutomergeStorageWrites();

        await selectTake('t1', 'take-2');
        await executeAppAction({
            type: 'splitClip',
            payload: { clipId: 'clip-2', beat: 4, resolvedBeat: 4 },
        });

        const lane = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1')!;
        const selectedTakes = lane.takes.filter((t) => t.selected).sort((a, b) => a.startBeat - b.startBeat);
        expect(selectedTakes.map((t) => [t.startBeat, t.endBeat])).toEqual([
            [0, 4],
            [4, 8],
        ]);
        expect(lane.baseGapAudioSources ?? []).toEqual([]);

        const clips = trackStore.value!.tracks[0]!.clips;
        expect(
            resolveClipsWithComping('t1', clips).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 8],
        ]);
        expect(
            resolveTrackClipsWithComping('t1', clips).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 8],
        ]);

        await undo();
        const laneAfterUndo = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1')!;
        expect(laneAfterUndo.takes.filter((t) => t.selected).map((t) => [t.startBeat, t.endBeat])).toEqual([[0, 8]]);
        const clipsAfterUndo = trackStore.value!.tracks[0]!.clips;
        expect(
            resolveClipsWithComping('t1', clipsAfterUndo).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([[0, 8, -4, 4]]);
        expect(
            resolveTrackClipsWithComping('t1', clipsAfterUndo).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([[0, 8, -4, 4]]);

        await redo();
        const laneAfterRedo = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1')!;
        const selectedAfterRedo = laneAfterRedo.takes.filter((t) => t.selected);
        selectedAfterRedo.sort((a, b) => a.startBeat - b.startBeat);
        expect(selectedAfterRedo.map((t) => [t.startBeat, t.endBeat])).toEqual([
            [0, 4],
            [4, 8],
        ]);
        const clipsAfterRedo = trackStore.value!.tracks[0]!.clips;
        expect(
            resolveClipsWithComping('t1', clipsAfterRedo).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 8],
        ]);
        expect(
            resolveTrackClipsWithComping('t1', clipsAfterRedo).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 8],
        ]);

        await selectTake('t1', 'take-1');
        expect(resolveClipsWithComping('t1', clipsAfterRedo).map((c) => c.id)).toEqual(['clip-1']);
        expect(resolveTrackClipsWithComping('t1', clipsAfterRedo).map((c) => c.id)).toEqual(['clip-1']);

        await undo();
        const laneAfterSelectUndo = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1')!;
        const selectedAfterUndo = laneAfterSelectUndo.takes.filter((t) => t.selected);
        selectedAfterUndo.sort((a, b) => a.startBeat - b.startBeat);
        expect(selectedAfterUndo.map((t) => [t.startBeat, t.endBeat])).toEqual([
            [0, 4],
            [4, 8],
        ]);
        expect(
            resolveClipsWithComping('t1', clipsAfterRedo).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 8],
        ]);
        expect(
            resolveTrackClipsWithComping('t1', clipsAfterRedo).map((c) => [
                c.startBeat,
                c.endBeat,
                c.sourceStartBeat,
                c.audioOffsetBeats,
            ])
        ).toEqual([
            [0, 4, -4, 4],
            [4, 8, 0, 8],
        ]);

        await redo();
        const laneAfterSelectRedo = takeLaneStore.value!.lanes.find((l) => l.trackId === 't1')!;
        expect(laneAfterSelectRedo.takes.filter((t) => t.selected).map((t) => [t.startBeat, t.endBeat])).toEqual([
            [0, 8],
        ]);
        expect(resolveClipsWithComping('t1', clipsAfterRedo).map((c) => c.id)).toEqual(['clip-1']);
        expect(resolveTrackClipsWithComping('t1', clipsAfterRedo).map((c) => c.id)).toEqual(['clip-1']);
    });

    it('Test 6: a selected take left on a previous alternative does not mask the active alternative', async () => {
        const initialTrack = trackStore.value!.tracks[0]!;
        const previousAlternativeId = initialTrack.activeAlternativeId;

        await selectTake('t1', 'take-2');
        await executeAppAction({
            type: 'createTrackAlternative',
            payload: {
                trackId: 't1',
                name: 'Alternative Copy',
                duplicateActive: true,
                alternativeId: 'alt-copy',
            },
        });
        await executeAppAction({
            type: 'switchTrackAlternative',
            payload: { trackId: 't1', alternativeId: previousAlternativeId },
        });
        expect(resolveClipsWithComping('t1', trackStore.value!.tracks[0]!.clips).map((clip) => clip.id)).toEqual([
            'clip-2',
        ]);

        await executeAppAction({
            type: 'switchTrackAlternative',
            payload: { trackId: 't1', alternativeId: 'alt-copy' },
        });

        const lane = takeLaneStore.value!.lanes.find((candidate) => candidate.trackId === 't1');
        expect(lane?.takes.find((take) => take.id === 'take-2')?.selected).toBe(true);
        const activeClips = trackStore.value!.tracks[0]!.clips;
        expect(activeClips.map((clip) => clip.id)).not.toContain('clip-2');
        expect(resolveClipsWithComping('t1', activeClips).map((clip) => clip.id)).toEqual(
            activeClips.map((clip) => clip.id)
        );
        expect(resolveTrackClipsWithComping('t1', activeClips).map((clip) => clip.id)).toEqual(
            activeClips.map((clip) => clip.id)
        );
    });

    it('Test 7: a selected take left behind by a whole-clip move does not mask its moved clip or its old span', async () => {
        await selectTake('t1', 'take-2');

        await executeAppAction({
            type: 'moveClip',
            payload: { clipId: 'clip-2', trackId: 't1', startBeat: 9 },
        });

        const lane = takeLaneStore.value!.lanes.find((candidate) => candidate.trackId === 't1');
        expect(lane?.takes.find((take) => take.id === 'take-2')?.startBeat).toBe(0);
        expect(lane?.takes.find((take) => take.id === 'take-2')?.endBeat).toBe(8);
        const clips = trackStore.value!.tracks[0]!.clips;
        expect(clips.map((clip) => [clip.id, clip.startBeat, clip.endBeat])).toEqual([
            ['clip-1', 0, 8],
            ['clip-2', 9, 17],
        ]);
        expect(resolveClipsWithComping('t1', clips).map((clip) => clip.id)).toEqual(['clip-1', 'clip-2']);
        expect(resolveTrackClipsWithComping('t1', clips).map((clip) => clip.id)).toEqual(['clip-1', 'clip-2']);
    });
});
