/**
 * A loop edit under a running play places its clips again (#7610).
 *
 * The engine holds each compensated clip cut at the seam of the region the play
 * started with. Moving the region, or turning looping on or off, has to replace
 * those parts in one batch — a clear and the programme cut for the new seam —
 * on exactly the strips that hold clips, at the compensation the play started
 * with. A maps write that leaves the region alone sends no clip batch at all.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { gainEnvelopeStore, takeLaneStore, type Track } from '#/modules/Arrangement/stores';
import { transportStore } from '#/modules/Transport/stores';

const mocks = vi.hoisted(() => ({
    readBuffer: vi.fn(),
    readLiveMidiProgramme: vi.fn(),
    warn: vi.fn(),
    notifyUser: vi.fn(),
}));

vi.mock('#/infra/logger/appLogger', () => ({
    logger: { error: vi.fn(), warn: mocks.warn, info: vi.fn(), debug: vi.fn() },
}));
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: mocks.notifyUser }));
// Eight slots a strip, so a handful of clips reaches the ceiling the engine
// holds at 1024; the admission itself stays the real one.
vi.mock('../../offlineRender/admitNativeClipExpansion', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../../offlineRender/admitNativeClipExpansion')>()),
    MAX_NATIVE_TRACK_CLIPS: 8,
}));
vi.mock('../rearmNativeLiveAutomationWriterInPlace', () => ({
    rearmNativeLiveAutomationWriterInPlace: vi.fn(),
}));
vi.mock('../readLiveMidiProgramme', () => ({
    readLiveMidiProgramme: mocks.readLiveMidiProgramme,
}));
vi.mock('../../../stores/audioBufferCache', () => ({
    audioBufferCache: { get: mocks.readBuffer },
}));

import {
    type AudioGraphApplyResult,
    type AudioGraphBackend,
    type AudioGraphCommand,
    type AudioGraphCommandBatch,
} from '../../../models/AudioGraphBackend';
import { type EngineLoopRegion, type EngineTransportMaps } from '../../../models/EngineTransportPosition';
import { offlinePpqEndpointProjectorState } from '../../../repositories/offlineScheduler/offlinePpqEndpointProjectorState';
import { clipProgrammeSource } from '../clipProgrammeSource';
import { disarmNativeLiveMidiWriter } from '../disarmNativeLiveMidiWriter';
import { nativeLiveGraphSession } from '../nativeLiveGraphSessionState';
import { nativeLiveMidiWriter } from '../nativeLiveMidiWriterState';
import { readLiveGraphProgramme } from '../readLiveGraphProgramme';
import { prepareNativeLiveClipReplacement } from '../prepareNativeLiveClipReplacement';
import { updateNativeLiveGraphSessionTransportMaps } from '../updateNativeLiveGraphSessionTransportMaps';

registerDeviceEnginePorts();

const SAMPLE_RATE = 48_000;
/** Beats 4 to 8 at 120 BPM. */
const LOOP: EngineLoopRegion = { enabled: true, startSeconds: 2, endSeconds: 4 };
const DELAY = 0.5;

const APPLIED: Extract<AudioGraphApplyResult, { application: 'applied' }> = {
    acceptance: 'accepted',
    application: 'applied',
    runtimeRevision: 1,
    reports: [],
};

function createTrack(id: string, clips: Track['clips']): Track {
    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ff0000',
        clips,
        devices: [],
        sends: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'hw_out',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function audioClip(
    trackId: string,
    startBeat: number,
    endBeat: number,
    id = `${trackId}-clip`
): Track['clips'][number] {
    return {
        id,
        trackId,
        name: 'clip',
        startBeat,
        endBeat,
        type: 'audio',
        audioBufferId: 'take',
        fadeInBeats: 0,
        fadeOutBeats: 0,
        gain: 1,
        color: '#00ff00',
        locked: false,
        muted: false,
    };
}

function mapsWith(loopRegion: EngineLoopRegion | null): EngineTransportMaps {
    return { tempo: [{ startSeconds: 0, beatsPerMinute: 120 }], timeSignature: [], loopRegion };
}

function appliedForBatch(batch: AudioGraphCommandBatch): AudioGraphApplyResult {
    const maps = batch.commands.find((command) => command.kind === 'set-transport-maps');
    const loopEnabled = maps?.kind === 'set-transport-maps' && maps.maps.loopRegion?.enabled === true;
    return { ...APPLIED, loopEnabled, admittedBatch: 3 };
}

const applied: AudioGraphCommandBatch[] = [];

function installSession(
    scheduledStripIds: readonly string[],
    applyImpl?: (batch: AudioGraphCommandBatch) => Promise<AudioGraphApplyResult>
): void {
    const backend: AudioGraphBackend = {
        backendId: 'native/live',
        apply: (batch) => {
            applied.push(batch);
            return applyImpl ? applyImpl(batch) : Promise.resolve(appliedForBatch(batch));
        },
        dispose: () => undefined,
    };
    nativeLiveGraphSession.backend = backend;
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map([
        ['compensated', DELAY],
        ['web-voiced', DELAY],
    ]);
    nativeLiveGraphSession.clipProgrammeSource = {
        // The clip at beat 7.5 sounds from 4.25 s once delayed, past a seam at
        // 4 s. The second strip holds the same clip but was left to Web Audio.
        stripTracks: [
            createTrack('compensated', [audioClip('compensated', 7.5, 8)]),
            createTrack('web-voiced', [audioClip('web-voiced', 7.5, 8)]),
        ],
        sampleRate: SAMPLE_RATE,
        scheduledStripIds: new Set(scheduledStripIds),
        installedClipCounts: new Map(scheduledStripIds.map((id) => [id, 1])),
        flatTempoBpm: 120,
        capacityExcludedClipIds: new Set(),
    };
}

beforeEach(() => {
    applied.length = 0;
    mocks.warn.mockClear();
    mocks.notifyUser.mockClear();
    mocks.readLiveMidiProgramme.mockReset();
    mocks.readLiveMidiProgramme.mockReturnValue({
        probabilitySeed: 0,
        exclusions: [],
        nativeVoicedStripIds: new Set<string>(),
        targets: [],
    });
    gainEnvelopeStore.set({ envelopes: {} });
    mocks.readBuffer.mockReturnValue({ duration: 10, length: 480_000, sampleRate: SAMPLE_RATE, numberOfChannels: 2 });
    offlinePpqEndpointProjectorState.project = ({ startPpq, endPpq, sampleRate }) => ({
        startSamples: startPpq * 0.5 * sampleRate,
        endSamples: endPpq * 0.5 * sampleRate,
        durationSamples: (endPpq - startPpq) * 0.5 * sampleRate,
        startSeconds: startPpq * 0.5,
        endSeconds: endPpq * 0.5,
        durationSeconds: (endPpq - startPpq) * 0.5,
    });
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = () => 120;
});

afterEach(() => {
    disarmNativeLiveMidiWriter();
    nativeLiveGraphSession.backend = null;
    nativeLiveGraphSession.clipProgrammeSource = null;
    nativeLiveGraphSession.loopRegion = null;
    nativeLiveGraphSession.loopEnabled = false;
    nativeLiveGraphSession.compensationDelaysByStripId = new Map();
    offlinePpqEndpointProjectorState.project = null;
    offlinePpqEndpointProjectorState.resolveTempoAtBeat = null;
});

/**
 * A clip command by where and on which passes it sounds; any other command
 * whole. A part is a window onto its parent, so where it sounds is its
 * window's frame, and the parent's own start rides along unchanged.
 */
function commandShape(command: AudioGraphCommand): unknown {
    if (command.kind !== 'schedule-clip') {
        return command;
    }
    const { trackId, startTime, passScope, window } = command.playback;
    return { kind: command.kind, trackId, startTime, atFrame: window?.atFrame, passScope };
}

function clipBatchShape(batch: AudioGraphCommandBatch | undefined): unknown[] | undefined {
    return batch?.commands.map(commandShape);
}

describe('re-placing the clip programme when the loop region moves', () => {
    it('keeps unproven or legacy source clocks on the ordinary loop route', () => {
        installSession(['compensated']);
        const source = nativeLiveGraphSession.clipProgrammeSource!;
        expect(prepareNativeLiveClipReplacement(LOOP)).toMatchObject({ kind: 'ready', tempoReprojectionSafe: false });
        const track = source.stripTracks[0]!;
        const clip = track.clips[0]!;
        const legacy = {
            ...source,
            tempoReprojectionSafe: true,
            stripTracks: [{ ...track, clips: [{ ...clip, audioOffsetBeats: 1 }] }],
        };
        nativeLiveGraphSession.clipProgrammeSource = legacy;
        expect(prepareNativeLiveClipReplacement(LOOP)).toMatchObject({ kind: 'ready', tempoReprojectionSafe: false });
        const incompleteLoop = {
            ...source,
            tempoReprojectionSafe: true,
            stripTracks: [
                {
                    ...track,
                    clips: [{ ...clip, loopEnabled: true, audioLoopStartSeconds: 0, audioLoopPassEntrySeconds: 0 }],
                },
            ],
        };
        nativeLiveGraphSession.clipProgrammeSource = incompleteLoop;
        expect(prepareNativeLiveClipReplacement(LOOP)).toMatchObject({ kind: 'ready', tempoReprojectionSafe: false });
    });

    it('places canonical trimmed and fully anchored loop sources in the prepared programme', () => {
        installSession(['compensated']);
        const source = nativeLiveGraphSession.clipProgrammeSource!;
        const trimmed = { ...audioClip('compensated', 0, 2), audioOffsetSeconds: 0.75, audioOffsetBeats: 1.5 };
        const looped = {
            ...audioClip('compensated', 4, 6, 'looped'),
            loopEnabled: true,
            loopLengthBeats: 2,
            audioOffsetSeconds: 0.5,
            audioLoopStartSeconds: 0.5,
            audioLoopPassEntrySeconds: 0.5,
            audioLoopPassOriginBeat: 4,
        };
        const track = createTrack('compensated', [trimmed, looped]);
        nativeLiveGraphSession.clipProgrammeSource = { ...source, tempoReprojectionSafe: true, stripTracks: [track] };
        const plan = prepareNativeLiveClipReplacement(LOOP);
        expect(plan).toMatchObject({ kind: 'ready', tempoReprojectionSafe: true });
        if (plan.kind !== 'ready') {
            throw new Error('clip programme was not prepared');
        }
        const scheduled = plan.commands.filter((command) => command.kind === 'schedule-clip');
        expect(scheduled).toBeDefined();
        expect(scheduled).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ playback: expect.objectContaining({ sourceOffsetSeconds: 0.75 }) }),
                expect.objectContaining({ playback: expect.objectContaining({ sourceOffsetSeconds: 0.5 }) }),
            ])
        );
    });

    it('records that an applied frozen programme cannot prove a plain source history', () => {
        const track = createTrack('frozen', [audioClip('frozen', 0, 2)]);
        const programme = readLiveGraphProgramme({
            stripTracks: [
                { ...track, frozen: true, freezeState: { status: 'frozen', freezeId: 'f1', frozenBufferId: 'bake' } },
            ],
            attachedInstanceIds: new Set(),
            sampleRate: SAMPLE_RATE,
        });
        expect(programme.bakedStripIds.has('frozen')).toBe(true);
        expect(programme.tempoReprojectionSafe).toBe(false);
    });

    it('retains the unsafe history when an installed comp is later removed', () => {
        const before = takeLaneStore.value;
        try {
            takeLaneStore.set({
                lanes: [
                    {
                        id: 'lane',
                        trackId: 'compensated',
                        takes: [
                            {
                                id: 'take',
                                clipId: 'compensated-clip',
                                name: 'Take',
                                startBeat: 0,
                                endBeat: 2,
                                selected: true,
                            },
                        ],
                        activeCompRegions: [{ startBeat: 0, endBeat: 2, takeId: 'take' }],
                    },
                ],
            });
            const track = createTrack('compensated', [audioClip('compensated', 0, 2)]);
            const programme = readLiveGraphProgramme({
                stripTracks: [track],
                attachedInstanceIds: new Set(),
                sampleRate: SAMPLE_RATE,
            });
            expect(programme.playbacksByStripId.has(track.id)).toBe(true);
            expect(programme.tempoReprojectionSafe).toBe(false);
            installSession(['compensated']);
            const installed = {
                ...nativeLiveGraphSession.clipProgrammeSource!,
                tempoReprojectionSafe: programme.tempoReprojectionSafe,
            };
            takeLaneStore.set({ lanes: [] });
            nativeLiveGraphSession.clipProgrammeSource = installed;
            expect(prepareNativeLiveClipReplacement(LOOP)).toMatchObject({
                kind: 'ready',
                tempoReprojectionSafe: false,
            });
        } finally {
            takeLaneStore.set(before);
        }
    });

    it('drops the installed source after an uncertain changed-loop batch that carries clips', async () => {
        installSession(['compensated'], () => Promise.reject(new Error('map reply lost')));
        const backend = nativeLiveGraphSession.backend;
        await expect(updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) })).rejects.toThrow(
            'map reply lost'
        );
        expect(applied).toHaveLength(1);
        expect(nativeLiveGraphSession.backend).toBe(backend);
        expect(nativeLiveGraphSession.clipProgrammeSource).toBeNull();
    });

    it('keeps installed clips but invalidates the clock when an uncertain changed-loop batch carries no clips', async () => {
        installSession([], () => Promise.reject(new Error('map reply lost')));
        const installed = nativeLiveGraphSession.clipProgrammeSource;
        const backend = nativeLiveGraphSession.backend;
        await expect(updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) })).rejects.toThrow(
            'map reply lost'
        );
        expect(applied).toHaveLength(1);
        expect(nativeLiveGraphSession.backend).toBe(backend);
        expect(nativeLiveGraphSession.clipProgrammeSource).toEqual({ ...installed, flatTempoBpm: null });
        expect(nativeLiveGraphSession.clipProgrammeSource?.stripTracks).toBe(installed?.stripTracks);
        expect(nativeLiveGraphSession.clipProgrammeSource?.installedClipCounts).toBe(installed?.installedClipCounts);
        expect(nativeLiveGraphSession.clipProgrammeSource?.scheduledStripIds).toBe(installed?.scheduledStripIds);
    });

    it('still installs the loop region and re-cuts clips when MIDI rearm prep throws', async () => {
        installSession(['compensated']);
        nativeLiveMidiWriter.pass = {
            stripTracks: [],
            carriedStripIds: new Set(),
            sampleRate: SAMPLE_RATE,
            probabilitySeed: 0,
            entrySeconds: 0,
            looping: false,
            loopRegion: null,
            lastLoopWraps: null,
            entryLoopWraps: null,
            observedLoopWraps: null,
            lastClearedBeforeSeconds: 0,
            openingPending: false,
            refusalReported: false,
            targets: [],
        };
        mocks.readLiveMidiProgramme.mockImplementationOnce(() => {
            throw new Error('rearm failed');
        });
        const result = await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        expect(result).toEqual({ outcome: 'updated' });
        expect(applied).toHaveLength(1);
        expect(applied[0]?.commands.map((command) => command.kind)).toEqual([
            'set-transport-maps',
            'clear-clips',
            'schedule-clip',
            'schedule-clip',
        ]);
        expect(nativeLiveMidiWriter.pendingRearm).toBe(true);
    });

    it('drops the installed source after an uncertain recut and sends no later recut', async () => {
        installSession(['compensated']);
        const apply = vi.fn((batch: AudioGraphCommandBatch) => {
            applied.push(batch);
            if (batch.commands.some((command) => command.kind === 'clear-clips')) {
                return Promise.resolve({
                    acceptance: 'accepted' as const,
                    application: 'needs-reconcile' as const,
                    compensation: 'not-attempted' as const,
                    reason: 'uncertain',
                    runtimeRevision: 1,
                    reports: [],
                });
            }
            return Promise.resolve(appliedForBatch(batch));
        });
        nativeLiveGraphSession.backend = { backendId: 'native/live', apply, dispose: () => undefined };
        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        expect(apply).toHaveBeenCalledOnce();
        expect(nativeLiveGraphSession.clipProgrammeSource).toBeNull();
        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith({ ...LOOP, endSeconds: 5 }) });
        expect(apply).toHaveBeenCalledTimes(2);
        expect(applied[1]?.commands.map((command) => command.kind)).toEqual(['set-transport-maps']);
    });

    it('seeds a witness only when startup maps and actual projection agree', () => {
        const base = {
            topology: { stripTracks: [] },
            session: { sampleRate: SAMPLE_RATE, transportMaps: mapsWith(null) },
            rebound: { commands: [] },
            exclusions: [],
        };
        expect(clipProgrammeSource({ ...base, projectedFlatTempoBpm: 120 }).flatTempoBpm).toBe(120);
        expect(clipProgrammeSource({ ...base, projectedFlatTempoBpm: 130 }).flatTempoBpm).toBeNull();
        expect(clipProgrammeSource(base).flatTempoBpm).toBeNull();
    });

    it('keeps a same-loop refusal but invalidates an uncertain changed-loop write', async () => {
        installSession(['compensated'], () =>
            Promise.resolve({ acceptance: 'rejected', application: 'not-applied', reason: 'unknown' })
        );
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;
        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
        expect(nativeLiveGraphSession.clipProgrammeSource?.flatTempoBpm).toBe(120);
        expect(applied).toHaveLength(1);
        applied.length = 0;
        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith({ ...LOOP, endSeconds: 5 }) });
        expect(nativeLiveGraphSession.clipProgrammeSource?.flatTempoBpm).toBeNull();
        expect(applied.map((batch) => batch.commands.map((command) => command.kind))).toEqual([
            ['set-transport-maps', 'clear-clips', 'schedule-clip'],
            ['set-transport-maps'],
        ]);
    });

    it('invalidates the witness if an applied loop recut used a different projection clock', async () => {
        installSession(['compensated']);
        const previous = transportStore.value;
        if (!previous) {
            throw new Error('Expected transport state');
        }
        try {
            transportStore.set({ ...previous, tempo: 130 });
            await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });
            expect(applied).toHaveLength(1);
            expect(nativeLiveGraphSession.clipProgrammeSource?.flatTempoBpm).toBeNull();
        } finally {
            transportStore.set(previous);
        }
    });

    it('clears and re-cuts the scheduled strips in the same batch as set-transport-maps', async () => {
        installSession(['compensated']);

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(applied).toHaveLength(1);
        expect(clipBatchShape(applied[0])).toEqual([
            { kind: 'set-transport-maps', maps: mapsWith(LOOP) },
            { kind: 'clear-clips', trackId: 'compensated' },
            {
                kind: 'schedule-clip',
                trackId: 'compensated',
                startTime: 4.25,
                atFrame: 204_000,
                passScope: 'every-pass',
            },
            {
                kind: 'schedule-clip',
                trackId: 'compensated',
                startTime: 4.25,
                atFrame: 108_000,
                passScope: 'after-wrap',
            },
        ]);
    });

    it('places the clips whole again when looping turns off', async () => {
        installSession(['compensated']);
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith({ ...LOOP, enabled: false }) });

        expect(clipBatchShape(applied[0])).toEqual([
            { kind: 'set-transport-maps', maps: mapsWith({ ...LOOP, enabled: false }) },
            { kind: 'clear-clips', trackId: 'compensated' },
            {
                kind: 'schedule-clip',
                trackId: 'compensated',
                startTime: 4.25,
                atFrame: undefined,
                passScope: undefined,
            },
        ]);
    });

    it('sends only set-transport-maps when the maps write leaves the region where it was', async () => {
        installSession(['compensated']);
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(clipBatchShape(applied[0])).toEqual([{ kind: 'set-transport-maps', maps: mapsWith(LOOP) }]);
    });

    it('sends only set-transport-maps for a play that scheduled no clips', async () => {
        installSession([]);

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(clipBatchShape(applied[0])).toEqual([{ kind: 'set-transport-maps', maps: mapsWith(LOOP) }]);
    });

    it('leaves out and names a clip the re-read cannot carry, as session start does', async () => {
        installSession(['compensated']);
        // The take left the buffer cache after the play started: the producer
        // drops the clip rather than send a sample the pool does not hold.
        mocks.readBuffer.mockReturnValue(undefined);

        await updateNativeLiveGraphSessionTransportMaps({ transportMaps: mapsWith(LOOP) });

        expect(clipBatchShape(applied[0])).toEqual([
            { kind: 'set-transport-maps', maps: mapsWith(LOOP) },
            { kind: 'clear-clips', trackId: 'compensated' },
        ]);
        // Only the strip this batch replaces is named; the Web Audio one was
        // never the native engine's to drop.
        expect(mocks.warn.mock.calls).toEqual([
            [
                '[AudioEngine] live programme excluded compensated-clip on strip compensated: ' +
                    'clip "clip" has no decoded material to register',
            ],
        ]);
    });
});

describe('the native clip slots a compensated clip cut at the seam spends', () => {
    /**
     * Beats 3 to 5, heard from 2 s to 3 s once delayed: it reaches into a loop
     * from 2 s, so the seam cuts it at the delayed loop start, 2.5 s.
     */
    const SEAM_CLIP = audioClip('compensated', 3, 5, 'seam-clip');
    /** Clips far past any loop here, each one uncut playback. */
    function farClips(count: number): Track['clips'] {
        return Array.from({ length: count }, (_, index) =>
            audioClip('compensated', 40 + 4 * index, 41 + 4 * index, `far-${String(index)}`)
        );
    }
    function readProgramme(clips: Track['clips'], loopRegion: EngineLoopRegion) {
        return readLiveGraphProgramme({
            stripTracks: [createTrack('compensated', clips)],
            attachedInstanceIds: new Set(),
            sampleRate: SAMPLE_RATE,
            compensationDelaysByStripId: new Map([['compensated', DELAY]]),
            loopRegion,
        });
    }

    it('charges a playback the seam cuts its worst case at play start, 3 + ceil(d / L) slots', () => {
        // Cut in two under a 2 s loop, it is charged 3 + ceil(0.5 / 2) = 4.
        // Four far clips fill the strip's eight slots exactly; a fifth is
        // refused, though the parts placed now would be only seven.
        const fits = readProgramme([SEAM_CLIP, ...farClips(4)], LOOP);
        expect(fits.exclusions).toEqual([]);
        expect(fits.playbacksByStripId.get('compensated')).toHaveLength(6);

        const over = readProgramme([SEAM_CLIP, ...farClips(5)], LOOP);
        expect(over.exclusions).toEqual([
            {
                stripId: 'compensated',
                subjectId: 'far-4',
                reason: 'clip "clip" on track "compensated": its expansion needs 1 of the 0 native clip slots the strip has left',
                cause: 'clip-capacity',
            },
        ]);
    });

    it('keeps the previous cuts and tells the musician when a shorter loop needs more slots than the strip has', async () => {
        installSession(['compensated']);
        const source = nativeLiveGraphSession.clipProgrammeSource!;
        nativeLiveGraphSession.clipProgrammeSource = {
            ...source,
            stripTracks: [createTrack('compensated', [SEAM_CLIP, ...farClips(1)])],
        };
        const installed = nativeLiveGraphSession.clipProgrammeSource;
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;

        // A 0.1 s loop cuts the clip into three parts and charges it
        // 3 + ceil(0.5 / 0.1) = 8 slots: the far clip the play is sounding no
        // longer fits beside it.
        const shortLoop = { enabled: true, startSeconds: 2, endSeconds: 2.1 };
        await updateNativeLiveGraphSessionTransportMaps({
            transportMaps: mapsWith(shortLoop),
        });

        // No clip clear or schedule reaches the engine; only the maps command.
        expect(clipBatchShape(applied[0])).toEqual([{ kind: 'set-transport-maps', maps: mapsWith(shortLoop) }]);
        expect(nativeLiveGraphSession.clipProgrammeSource).toMatchObject({ flatTempoBpm: null });
        expect(nativeLiveGraphSession.clipProgrammeSource.stripTracks).toBe(installed.stripTracks);
        expect(nativeLiveGraphSession.clipProgrammeSource.installedClipCounts).toBe(installed.installedClipCounts);
        expect(nativeLiveGraphSession.clipProgrammeSource.scheduledStripIds).toBe(installed.scheduledStripIds);
        expect(mocks.notifyUser).toHaveBeenCalledTimes(1);
        expect(mocks.notifyUser).toHaveBeenCalledWith(
            expect.stringContaining('keeps the clips placed for the previous loop'),
            'warning'
        );
        expect(mocks.warn.mock.calls).toEqual([
            [
                '[nativeLiveGraph] loop edit kept the previous clip cuts: clip "clip" on track "compensated": ' +
                    'its expansion needs 1 of the 0 native clip slots the strip has left',
            ],
        ]);
    });

    it('re-places the clips once the new loop fits, and remembers what it left out', async () => {
        installSession(['compensated']);
        const source = nativeLiveGraphSession.clipProgrammeSource!;
        nativeLiveGraphSession.clipProgrammeSource = {
            ...source,
            stripTracks: [createTrack('compensated', [SEAM_CLIP, ...farClips(1)])],
        };
        nativeLiveGraphSession.loopRegion = LOOP;
        nativeLiveGraphSession.loopEnabled = true;

        await updateNativeLiveGraphSessionTransportMaps({
            transportMaps: mapsWith({ enabled: true, startSeconds: 2, endSeconds: 3.5 }),
        });

        expect(applied).toHaveLength(1);
        expect(mocks.notifyUser).not.toHaveBeenCalled();
        expect(nativeLiveGraphSession.clipProgrammeSource.capacityExcludedClipIds).toEqual(new Set());
    });
});
