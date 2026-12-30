import { beforeEach, describe, expect, it, vi } from 'vitest';

import { notifyUser } from '#/utils/Notification/notifyUser';

import { type Clip, type Track, type TrackKind } from '../../models/Track';
import { setDeviceStateCopiers } from '../device/deviceStateCopiers';
import { duplicateTrack } from '../duplicateTrack';

import type { TrackState } from '../../repositories/track/getTrackState';

type ClipCopy = { sourceClipId: string; targetClipId: string };
type AutomationClipCopy = ClipCopy & { targetTrackId: string };
type Rollback = () => void;
type AddTrackInput = {
    id?: string;
    name: string;
    kind: TrackKind;
    select?: boolean;
};
type AddTrack = (input: AddTrackInput) => Track | null;
type UpdateTrack = (trackId: string, updater: (track: Track) => Track) => void;
type DuplicateMidiClipData = (input: { copies: readonly ClipCopy[] }) => Rollback;
type DuplicateClipAutomationBatch = (input: { copies: readonly AutomationClipCopy[] }) => Rollback;

const mocks = vi.hoisted(() => {
    const callOrder: string[] = [];

    return {
        callOrder,
        getTrackById: vi.fn<(trackId: string) => Track | undefined>(),
        getTrackState: vi.fn<() => TrackState | null>(),
        setTrackState: vi.fn<(state: TrackState) => void>(),
        updateTrack: vi.fn<UpdateTrack>(),
        addTrack: vi.fn<AddTrack>(),
        duplicateMidiClipData: vi.fn<DuplicateMidiClipData>(),
        duplicateClipAutomationBatch: vi.fn<DuplicateClipAutomationBatch>(),
    };
});
const injectedWithheldDeviceTypes = vi.hoisted(() => new Set<string>());

vi.mock('../../repositories/track/getTrackById', () => ({ getTrackById: mocks.getTrackById }));
vi.mock('../../repositories/track/getTrackState', () => ({ getTrackState: mocks.getTrackState }));
vi.mock('../../repositories/track/setTrackState', () => ({ setTrackState: mocks.setTrackState }));
vi.mock('../../repositories/track/updateTrack', () => ({ updateTrack: mocks.updateTrack }));
vi.mock('../addTrack', () => ({ addTrack: mocks.addTrack }));
vi.mock('#/modules/MIDI/useCases', () => ({ duplicateMidiClipData: mocks.duplicateMidiClipData }));
vi.mock('#/modules/Automation/useCases', () => ({
    duplicateClipAutomationBatch: mocks.duplicateClipAutomationBatch,
}));
vi.mock('#/infra/release/deviceReleaseAdmission', async (importOriginal) => {
    const actual = await importOriginal<typeof import('#/infra/release/deviceReleaseAdmission')>();

    return {
        ...actual,
        findWithheldDeviceType: (devices: ReadonlyArray<{ type: string }>) =>
            devices.find(({ type }) => injectedWithheldDeviceTypes.has(type))?.type ??
            actual.findWithheldDeviceType(devices),
    };
});
vi.mock('#/utils/Notification/notifyUser', () => ({ notifyUser: vi.fn() }));

function createClip(input: Partial<Clip> & Pick<Clip, 'id' | 'type'>): Clip {
    return {
        ...input,
        id: input.id,
        trackId: input.trackId ?? 'source-track',
        name: input.name ?? `Clip ${input.id}`,
        startBeat: input.startBeat ?? 0,
        endBeat: input.endBeat ?? 4,
        type: input.type,
        fadeInBeats: input.fadeInBeats ?? 0,
        fadeOutBeats: input.fadeOutBeats ?? 0,
        gain: input.gain ?? 1,
        color: input.color ?? '#22c55e',
        locked: input.locked ?? false,
        muted: input.muted ?? false,
    };
}

function createTrack(overrides: Partial<Track> = {}): Track {
    return {
        id: 'track-default',
        name: 'Default track',
        kind: 'midi',
        muted: false,
        soloed: false,
        armed: false,
        gain: 0.8,
        pan: 0,
        color: '#2563eb',
        clips: [],
        devices: [],
        sends: [],
        midiFx: [],
        frozen: false,
        freezeState: { status: 'unfrozen' },
        parentId: null,
        collapsed: false,
        inputMonitoring: 'auto',
        hidden: false,
        disabled: false,
        height: 80,
        outputId: 'master',
        automationMode: 'read',
        groupId: null,
        soloSafe: false,
        notes: '',
        inputId: null,
        activeAlternativeId: '',
        alternatives: [],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        ...overrides,
    };
}

function requireFirst<TValue>(values: readonly TValue[], label: string): TValue {
    const value = values[0];
    if (value === undefined) {
        throw new Error(`Expected ${label}`);
    }

    return value;
}

function requireUpdatedTrack(): Track {
    const updateCall = mocks.updateTrack.mock.calls[0];
    if (updateCall === undefined) {
        throw new Error('Expected updateTrack call');
    }

    const [trackId, updater] = updateCall;
    return updater(createTrack({ id: trackId }));
}

function returnCreatedTrack(): void {
    mocks.addTrack.mockImplementation((input) => {
        if (input.id === undefined) {
            throw new Error('Expected generated track ID');
        }

        return createTrack({ id: input.id, name: input.name, kind: input.kind });
    });
}

function simulateArrangementAddTrack(startingState: TrackState, uuid: string): () => TrackState {
    let arrangementState = startingState;
    mocks.getTrackState.mockImplementation(() => arrangementState);
    mocks.setTrackState.mockImplementation((state) => {
        arrangementState = state;
    });
    mocks.addTrack.mockImplementation((input) => {
        if (input.id === undefined) {
            throw new Error('Expected generated track ID');
        }
        const initialAlternativeId = `alt-${uuid}`;
        const devices: Track['devices'] = [];
        if (input.kind === 'midi') {
            devices.push({
                id: `dev-synth-${uuid}`,
                name: 'Synth',
                type: 'builtin-synth',
                bypassed: false,
                parameterValues: {},
            });
        }
        const track = createTrack({
            id: input.id,
            name: input.name,
            kind: input.kind,
            activeAlternativeId: initialAlternativeId,
            alternatives: [{ id: initialAlternativeId, name: 'Alternative 1', clips: [] }],
            devices,
        });
        arrangementState = {
            ...arrangementState,
            tracks: [...arrangementState.tracks, track],
            selectedTrackId: track.id,
        };
        return track;
    });
    return () => arrangementState;
}

describe('duplicateTrack', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        setDeviceStateCopiers({});
        injectedWithheldDeviceTypes.clear();
        mocks.callOrder.length = 0;
        mocks.getTrackById.mockReturnValue(undefined);
        mocks.getTrackState.mockReturnValue({ tracks: [], selectedTrackId: null });
        mocks.addTrack.mockReturnValue(null);
        mocks.updateTrack.mockImplementation(() => {
            mocks.callOrder.push('updateTrack');
        });
        mocks.duplicateMidiClipData.mockImplementation(() => {
            mocks.callOrder.push('duplicateMidiClipData');
            return () => {
                mocks.callOrder.push('rollbackMidi');
            };
        });
        mocks.duplicateClipAutomationBatch.mockImplementation(() => {
            mocks.callOrder.push('duplicateClipAutomationBatch');
            return () => {
                mocks.callOrder.push('rollbackAutomation');
            };
        });
    });

    it('does nothing when the source track is missing', () => {
        duplicateTrack('track-missing');

        expect(mocks.addTrack).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.duplicateMidiClipData).not.toHaveBeenCalled();
        expect(mocks.duplicateClipAutomationBatch).not.toHaveBeenCalled();
    });

    it('does not duplicate the singleton master track', () => {
        mocks.getTrackById.mockReturnValue(createTrack({ id: 'master', kind: 'master' }));

        duplicateTrack('master');

        expect(mocks.addTrack).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
    });

    it('rejects tracks containing a withheld device before mutation', () => {
        injectedWithheldDeviceTypes.add('test-withheld-device');
        const source = createTrack({
            id: 'track-source',
            devices: [
                {
                    id: 'withheld-source',
                    name: 'Withheld test device',
                    type: 'test-withheld-device',
                    bypassed: false,
                    parameterValues: {},
                },
            ],
        });
        mocks.getTrackById.mockReturnValue(source);

        expect(duplicateTrack(source.id)).toBeNull();

        expect(notifyUser).toHaveBeenCalledWith(
            'Track contains withheld device "test-withheld-device" and was not duplicated.',
            'warning'
        );
        expect(mocks.getTrackState).not.toHaveBeenCalled();
        expect(mocks.addTrack).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
    });

    it('uses a caller-prepared destination track id', () => {
        const source = createTrack({ id: 'track-source' });
        mocks.getTrackById.mockReturnValue(source);
        returnCreatedTrack();

        duplicateTrack(source.id, { targetTrackId: 'track-ai-copy' });

        expect(mocks.addTrack).toHaveBeenCalledWith(
            expect.objectContaining({
                id: 'track-ai-copy',
            })
        );
        expect(mocks.updateTrack).toHaveBeenCalledWith('track-ai-copy', expect.any(Function));
    });

    it('preserves the source MIDI output route on the duplicate', () => {
        const source = createTrack({
            id: 'track-source',
            kind: 'midi',
            midiOutputTrackId: 'destination-track',
        });
        mocks.getTrackById.mockReturnValue(source);
        returnCreatedTrack();

        duplicateTrack(source.id);

        expect(requireUpdatedTrack().midiOutputTrackId).toBe('destination-track');
    });

    it('does not create satellite state when adding the duplicate track fails', () => {
        const source = createTrack({
            id: 'track-source',
            alternatives: [
                {
                    id: 'alt-source',
                    name: 'Source alternative',
                    clips: [
                        createClip({ id: 'clip-midi', type: 'midi' }),
                        createClip({ id: 'clip-audio', type: 'audio' }),
                    ],
                },
            ],
            activeAlternativeId: 'alt-source',
        });
        mocks.getTrackById.mockReturnValue(source);

        duplicateTrack(source.id);

        expect(mocks.addTrack).toHaveBeenCalledTimes(1);
        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.duplicateMidiClipData).not.toHaveBeenCalled();
        expect(mocks.duplicateClipAutomationBatch).not.toHaveBeenCalled();
        expect(mocks.callOrder).toEqual([]);
    });

    it('scopes rollback when addTrack writes and then returns null', () => {
        const collisionUuid = 'aaaaaaaa-0000-4000-8000-000000000000';
        const generatedTrackId = `track-dup-${collisionUuid}`;
        const source = createTrack({ id: 'track-source' });
        const collidingSnapshotTrack = createTrack({ id: generatedTrackId, name: 'Preexisting collision' });
        const arrangementSnapshot: TrackState = {
            tracks: [source, collidingSnapshotTrack],
            selectedTrackId: source.id,
            ghostClips: [],
        };
        const mutatedSource = { ...source, notes: 'intervening source edit' };
        const unrelatedTrack = createTrack({ id: 'track-unrelated' });
        const interveningGhost = createClip({ id: 'clip-intervening', type: 'audio' });
        let arrangementState = arrangementSnapshot;
        vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(collisionUuid);
        mocks.getTrackById.mockReturnValue(source);
        mocks.getTrackState.mockImplementation(() => arrangementState);
        mocks.setTrackState.mockImplementation((state) => {
            arrangementState = state;
        });
        mocks.addTrack.mockImplementation((input) => {
            const generatedTrack = createTrack({ id: input.id ?? 'missing-generated-id' });
            arrangementState = {
                tracks: [mutatedSource, collidingSnapshotTrack, generatedTrack, unrelatedTrack],
                selectedTrackId: generatedTrack.id,
                ghostClips: [interveningGhost],
            };
            return null;
        });

        duplicateTrack(source.id);

        expect(arrangementState.tracks).toEqual([mutatedSource, collidingSnapshotTrack, unrelatedTrack]);
        expect(arrangementState.tracks[1]).toBe(collidingSnapshotTrack);
        expect(arrangementState.selectedTrackId).toBe(source.id);
        expect(arrangementState.ghostClips).toEqual([interveningGhost]);
        expect(mocks.setTrackState).toHaveBeenCalledOnce();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.duplicateMidiClipData).not.toHaveBeenCalled();
        expect(mocks.duplicateClipAutomationBatch).not.toHaveBeenCalled();
    });

    it('forwards ordered MIDI and automation pairs after updating a mixed multi-alternative duplicate', () => {
        const sourceMidiOne = createClip({
            id: 'clip-midi-one',
            type: 'midi',
            name: 'MIDI one',
            startBeat: 2,
            endBeat: 6,
            gain: 0.7,
        });
        const sourceAudio = createClip({
            id: 'clip-audio',
            type: 'audio',
            name: 'Audio',
            audioBufferId: 'buffer-audio',
            startBeat: 8,
            endBeat: 16,
            locked: true,
        });
        const sourceMidiTwo = createClip({
            id: 'clip-midi-two',
            type: 'midi',
            name: 'MIDI two',
            muted: true,
            color: '#f97316',
        });
        const source = createTrack({
            id: 'track-source',
            name: 'Source track',
            kind: 'midi',
            gain: 0.43,
            pan: -0.25,
            color: '#0891b2',
            devices: [
                {
                    id: 'device-source',
                    name: 'Delay',
                    type: 'delay',
                    bypassed: false,
                    parameterValues: { mix: 0.4 },
                },
            ],
            sends: [{ busId: 'bus-reverb', level: 0.6, preFader: true }],
            vcaGroupId: 'vca-source',
            outputId: 'bus-main',
            followChordTrack: true,
            notes: 'Keep this note',
            alternatives: [
                {
                    id: 'alt-source-one',
                    name: 'Alternative one',
                    clips: [sourceMidiOne, sourceAudio],
                },
                {
                    id: 'alt-source-two',
                    name: 'Alternative two',
                    clips: [sourceMidiTwo],
                },
            ],
            activeAlternativeId: 'alt-source-two',
            clips: [sourceMidiTwo],
        });
        mocks.getTrackById.mockReturnValue(source);
        returnCreatedTrack();

        duplicateTrack(source.id);

        const updatedTrack = requireUpdatedTrack();
        const firstAlternative = requireFirst(updatedTrack.alternatives, 'first copied alternative');
        const secondAlternative = updatedTrack.alternatives[1];
        if (secondAlternative === undefined) {
            throw new Error('Expected second copied alternative');
        }
        const copiedMidiOne = requireFirst(firstAlternative.clips, 'first copied clip');
        const copiedAudio = firstAlternative.clips[1];
        if (copiedAudio === undefined) {
            throw new Error('Expected copied audio clip');
        }
        const copiedMidiTwo = requireFirst(secondAlternative.clips, 'second copied MIDI clip');
        const copiedDevice = requireFirst(updatedTrack.devices, 'copied device');

        expect(mocks.addTrack).toHaveBeenCalledTimes(1);
        expect(mocks.addTrack).toHaveBeenCalledWith(
            expect.objectContaining({
                name: `${source.name} (copy)`,
                kind: source.kind,
            })
        );
        expect(mocks.updateTrack).toHaveBeenCalledTimes(1);
        expect(updatedTrack.gain).toBe(source.gain);
        expect(updatedTrack.pan).toBe(source.pan);
        expect(updatedTrack.color).toBe(source.color);
        expect(updatedTrack.sends).toEqual(source.sends);
        expect(updatedTrack.vcaGroupId).toBe(source.vcaGroupId);
        expect(updatedTrack.outputId).toBe(source.outputId);
        expect(updatedTrack.followChordTrack).toBe(source.followChordTrack);
        expect(updatedTrack.notes).toBe(source.notes);
        expect(updatedTrack.id).toMatch(/^track-dup-[0-9a-f-]{36}$/);
        expect(firstAlternative.id).toMatch(/^alt-dup-[0-9a-f-]{36}$/);
        expect(secondAlternative.id).toMatch(/^alt-dup-[0-9a-f-]{36}$/);
        expect(updatedTrack.activeAlternativeId).toBe(secondAlternative.id);
        expect(updatedTrack.clips).toBe(secondAlternative.clips);
        expect(copiedMidiOne).toEqual({ ...sourceMidiOne, id: copiedMidiOne.id, trackId: updatedTrack.id });
        expect(copiedAudio).toEqual({ ...sourceAudio, id: copiedAudio.id, trackId: updatedTrack.id });
        expect(copiedMidiTwo).toEqual({ ...sourceMidiTwo, id: copiedMidiTwo.id, trackId: updatedTrack.id });
        expect(copiedMidiOne.id).toMatch(/^clip-dup-[0-9a-f-]{36}$/);
        expect(copiedAudio.id).toMatch(/^clip-dup-[0-9a-f-]{36}$/);
        expect(copiedMidiTwo.id).toMatch(/^clip-dup-[0-9a-f-]{36}$/);
        expect(copiedDevice).toEqual({ ...source.devices[0], id: copiedDevice.id });
        expect(copiedDevice.id).toMatch(/^dev-dup-[0-9a-f-]{36}$/);
        expect(copiedDevice).not.toBe(source.devices[0]);
        expect(mocks.duplicateMidiClipData).toHaveBeenCalledTimes(1);
        expect(mocks.duplicateMidiClipData).toHaveBeenCalledWith({
            copies: [
                { sourceClipId: sourceMidiOne.id, targetClipId: copiedMidiOne.id },
                { sourceClipId: sourceMidiTwo.id, targetClipId: copiedMidiTwo.id },
            ],
        });
        expect(mocks.duplicateClipAutomationBatch).toHaveBeenCalledTimes(1);
        expect(mocks.duplicateClipAutomationBatch).toHaveBeenCalledWith({
            copies: [
                { sourceClipId: sourceMidiOne.id, targetClipId: copiedMidiOne.id, targetTrackId: updatedTrack.id },
                { sourceClipId: sourceAudio.id, targetClipId: copiedAudio.id, targetTrackId: updatedTrack.id },
                { sourceClipId: sourceMidiTwo.id, targetClipId: copiedMidiTwo.id, targetTrackId: updatedTrack.id },
            ],
        });
        expect(mocks.callOrder).toEqual(['updateTrack', 'duplicateMidiClipData', 'duplicateClipAutomationBatch']);
    });

    it('copies the active alternative from the track clips, not from its stale stored copy', () => {
        const removedFromMainRow = createClip({ id: 'clip-removed', type: 'audio' });
        const liveClip = createClip({ id: 'clip-live', type: 'audio' });
        const parkedClip = createClip({ id: 'clip-parked', type: 'audio' });
        const source = createTrack({
            id: 'track-source',
            kind: 'audio',
            alternatives: [
                { id: 'alt-active', name: 'Active', clips: [removedFromMainRow] },
                { id: 'alt-parked', name: 'Parked', clips: [parkedClip] },
            ],
            activeAlternativeId: 'alt-active',
            clips: [liveClip],
        });
        mocks.getTrackById.mockReturnValue(source);
        returnCreatedTrack();

        duplicateTrack(source.id);

        const updatedTrack = requireUpdatedTrack();
        expect(updatedTrack.clips.map((copy) => copy.name)).toEqual([liveClip.name]);
        expect(updatedTrack.alternatives.map((alternative) => alternative.clips.length)).toEqual([1, 1]);
        expect(mocks.duplicateClipAutomationBatch).toHaveBeenCalledWith({
            copies: [
                expect.objectContaining({ sourceClipId: liveClip.id }),
                expect.objectContaining({ sourceClipId: parkedClip.id }),
            ],
        });
    });

    it.each([
        { label: 'restores selection still owned by the duplicate', interveningSelection: false },
        { label: 'preserves an intervening selection', interveningSelection: true },
    ])('$label when addTrack writes and then throws', ({ interveningSelection }) => {
        const source = createTrack({ id: 'track-source' });
        const arrangementSnapshot: TrackState = {
            tracks: [source],
            selectedTrackId: source.id,
            ghostClips: [],
        };
        const originalFailure = new Error('addTrack failed after writing');
        const mutatedSource = { ...source, notes: 'intervening source edit' };
        const interveningGhost = createClip({ id: 'clip-intervening', type: 'audio' });
        let arrangementState = arrangementSnapshot;
        mocks.getTrackById.mockReturnValue(source);
        mocks.getTrackState.mockImplementation(() => arrangementState);
        mocks.setTrackState.mockImplementation((state) => {
            arrangementState = state;
        });
        mocks.addTrack.mockImplementation((input) => {
            const generatedTrack = createTrack({ id: input.id ?? 'missing-generated-id' });
            arrangementState = {
                ...arrangementState,
                tracks: [mutatedSource, generatedTrack],
                selectedTrackId: interveningSelection ? 'track-intervening' : generatedTrack.id,
                ghostClips: [interveningGhost],
            };
            throw originalFailure;
        });

        let thrown: unknown;
        try {
            duplicateTrack(source.id);
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBe(originalFailure);
        expect(arrangementState.tracks).toEqual([mutatedSource]);
        expect(arrangementState.tracks[0]).toBe(mutatedSource);
        expect(arrangementState.selectedTrackId).toBe(interveningSelection ? 'track-intervening' : source.id);
        expect(arrangementState.ghostClips).toEqual([interveningGhost]);
        expect(mocks.setTrackState).toHaveBeenCalledOnce();
        expect(mocks.duplicateMidiClipData).not.toHaveBeenCalled();
        expect(mocks.duplicateClipAutomationBatch).not.toHaveBeenCalled();
    });

    it.each(['update', 'device', 'midi', 'automation'] as const)(
        'restores exact owner snapshots and preserves the original %s failure',
        (failurePoint) => {
            const sourceClip = createClip({ id: 'clip-midi', type: 'midi' });
            const source = createTrack({
                id: 'track-source',
                alternatives: [{ id: 'alt-source', name: 'Source alternative', clips: [sourceClip] }],
                activeAlternativeId: 'alt-source',
                clips: [sourceClip],
                devices: [
                    { id: 'device-yeast', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                    { id: 'device-bacteria', name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues: {} },
                ],
            });
            setDeviceStateCopiers({
                yeast: () => {
                    mocks.callOrder.push('copyDeviceState');
                    return () => {
                        mocks.callOrder.push('rollbackDeviceState');
                    };
                },
                bacteria: () => {
                    if (failurePoint === 'device') {
                        throw originalFailure;
                    }
                    return () => undefined;
                },
            });
            const arrangementSnapshot: TrackState = {
                tracks: [source],
                selectedTrackId: source.id,
                ghostClips: [sourceClip],
            };
            const midiSnapshot = { values: ['midi-before'] };
            const automationSnapshot = { values: ['automation-before'] };
            const midiSnapshotValue = structuredClone(midiSnapshot);
            const automationSnapshotValue = structuredClone(automationSnapshot);
            const originalFailure = new Error(`${failurePoint} failed`);
            let arrangementState = arrangementSnapshot;
            let midiState = midiSnapshot;
            let automationState = automationSnapshot;

            mocks.getTrackById.mockReturnValue(source);
            mocks.getTrackState.mockImplementation(() => arrangementState);
            mocks.setTrackState.mockImplementation((state) => {
                mocks.callOrder.push('rollbackArrangement');
                arrangementState = state;
            });
            mocks.addTrack.mockImplementation((input) => {
                const track = createTrack({ id: input.id, name: input.name, kind: input.kind });
                mocks.callOrder.push('addTrack');
                arrangementState = {
                    ...arrangementState,
                    tracks: [...arrangementState.tracks, track],
                    selectedTrackId: track.id,
                };
                return track;
            });
            mocks.updateTrack.mockImplementation((trackId, updater) => {
                mocks.callOrder.push('updateTrack');
                if (failurePoint === 'update') {
                    arrangementState = {
                        ...arrangementState,
                        tracks: arrangementState.tracks.map((track) =>
                            track.id === source.id ? { ...track, notes: 'intervening source edit' } : track
                        ),
                        ghostClips: [],
                    };
                    throw originalFailure;
                }
                arrangementState = {
                    ...arrangementState,
                    tracks: arrangementState.tracks.map((track) => (track.id === trackId ? updater(track) : track)),
                };
            });
            mocks.duplicateMidiClipData.mockImplementation(() => {
                mocks.callOrder.push('duplicateMidiClipData');
                if (failurePoint === 'midi') {
                    throw originalFailure;
                }
                midiState = { values: ['midi-committed'] };
                return () => {
                    mocks.callOrder.push('rollbackMidi');
                    midiState = midiSnapshot;
                };
            });
            mocks.duplicateClipAutomationBatch.mockImplementation(() => {
                mocks.callOrder.push('duplicateClipAutomationBatch');
                if (failurePoint === 'automation') {
                    throw originalFailure;
                }
                automationState = { values: ['automation-committed'] };
                return () => {
                    mocks.callOrder.push('rollbackAutomation');
                    automationState = automationSnapshot;
                };
            });

            let thrown: unknown;
            try {
                duplicateTrack(source.id);
            } catch (error) {
                thrown = error;
            }

            const expectedOrder = {
                update: ['addTrack', 'updateTrack', 'rollbackArrangement'],
                device: ['addTrack', 'updateTrack', 'copyDeviceState', 'rollbackDeviceState', 'rollbackArrangement'],
                midi: [
                    'addTrack',
                    'updateTrack',
                    'copyDeviceState',
                    'duplicateMidiClipData',
                    'rollbackDeviceState',
                    'rollbackArrangement',
                ],
                automation: [
                    'addTrack',
                    'updateTrack',
                    'copyDeviceState',
                    'duplicateMidiClipData',
                    'duplicateClipAutomationBatch',
                    'rollbackMidi',
                    'rollbackDeviceState',
                    'rollbackArrangement',
                ],
            }[failurePoint];

            expect(thrown).toBe(originalFailure);
            expect(arrangementState.tracks).toHaveLength(1);
            expect(arrangementState.tracks[0]?.id).toBe(source.id);
            expect(arrangementState.tracks[0]?.notes).toBe(
                failurePoint === 'update' ? 'intervening source edit' : source.notes
            );
            expect(arrangementState.selectedTrackId).toBe(source.id);
            expect(arrangementState.ghostClips).toEqual(failurePoint === 'update' ? [] : [sourceClip]);
            expect(midiState).toBe(midiSnapshot);
            expect(midiState).toEqual(midiSnapshotValue);
            expect(automationState).toBe(automationSnapshot);
            expect(automationState).toEqual(automationSnapshotValue);
            expect(mocks.callOrder).toEqual(expectedOrder);
        }
    );

    it('continues reverse rollback after a rollback error without masking the original failure', () => {
        const sourceClip = createClip({ id: 'clip-midi', type: 'midi' });
        const source = createTrack({
            id: 'track-source',
            alternatives: [{ id: 'alt-source', name: 'Source alternative', clips: [sourceClip] }],
            activeAlternativeId: 'alt-source',
            clips: [sourceClip],
        });
        const arrangementSnapshot: TrackState = { tracks: [source], selectedTrackId: source.id };
        const originalFailure = new Error('automation failed');
        let arrangementState = arrangementSnapshot;
        mocks.getTrackById.mockReturnValue(source);
        mocks.getTrackState.mockImplementation(() => arrangementState);
        mocks.setTrackState.mockImplementation(() => {
            mocks.callOrder.push('rollbackArrangement');
            throw new Error('arrangement rollback failed');
        });
        mocks.addTrack.mockImplementation((input) => {
            const track = createTrack({ id: input.id ?? 'missing-generated-id', name: input.name, kind: input.kind });
            arrangementState = {
                ...arrangementState,
                tracks: [...arrangementState.tracks, track],
                selectedTrackId: track.id,
            };
            return track;
        });
        mocks.duplicateMidiClipData.mockImplementation(() => {
            mocks.callOrder.push('duplicateMidiClipData');
            return () => {
                mocks.callOrder.push('rollbackMidi');
                throw new Error('rollback failed');
            };
        });
        mocks.duplicateClipAutomationBatch.mockImplementation(() => {
            mocks.callOrder.push('duplicateClipAutomationBatch');
            throw originalFailure;
        });

        let thrown: unknown;
        try {
            duplicateTrack(source.id);
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBe(originalFailure);
        expect(mocks.callOrder).toEqual([
            'updateTrack',
            'duplicateMidiClipData',
            'duplicateClipAutomationBatch',
            'rollbackMidi',
            'rollbackArrangement',
        ]);
    });

    it('keeps the device copier error when an earlier device copy rollback throws', () => {
        const source = createTrack({
            id: 'track-source',
            devices: [
                { id: 'device-yeast', name: 'Yeast', type: 'yeast', bypassed: false, parameterValues: {} },
                { id: 'device-bacteria', name: 'Bacteria', type: 'bacteria', bypassed: false, parameterValues: {} },
            ],
        });
        const originalFailure = new Error('bacteria copy failed');
        let arrangementState: TrackState = { tracks: [source], selectedTrackId: source.id };
        setDeviceStateCopiers({
            yeast: () => () => {
                mocks.callOrder.push('rollbackDeviceState');
                throw new Error('device rollback failed');
            },
            bacteria: () => {
                throw originalFailure;
            },
        });
        mocks.getTrackById.mockReturnValue(source);
        mocks.getTrackState.mockImplementation(() => arrangementState);
        mocks.setTrackState.mockImplementation((state) => {
            mocks.callOrder.push('rollbackArrangement');
            arrangementState = state;
        });
        mocks.addTrack.mockImplementation((input) => {
            const track = createTrack({ id: input.id, name: input.name, kind: input.kind });
            arrangementState = { ...arrangementState, tracks: [...arrangementState.tracks, track] };
            return track;
        });

        let thrown: unknown;
        try {
            duplicateTrack(source.id);
        } catch (error) {
            thrown = error;
        }

        expect(thrown).toBe(originalFailure);
        expect(mocks.callOrder).toEqual(['updateTrack', 'rollbackDeviceState', 'rollbackArrangement']);
    });

    it('does not invoke MIDI duplication when the duplicate has no MIDI clips', () => {
        const sourceAudio = createClip({ id: 'clip-audio', type: 'audio' });
        const source = createTrack({
            id: 'track-source',
            kind: 'audio',
            alternatives: [{ id: 'alt-source', name: 'Audio alternative', clips: [sourceAudio] }],
            activeAlternativeId: 'alt-source',
            clips: [sourceAudio],
        });
        mocks.getTrackById.mockReturnValue(source);
        returnCreatedTrack();

        duplicateTrack(source.id);

        const updatedTrack = requireUpdatedTrack();
        const copiedAlternative = requireFirst(updatedTrack.alternatives, 'copied audio alternative');
        const copiedAudio = requireFirst(copiedAlternative.clips, 'copied audio clip');

        expect(mocks.duplicateMidiClipData).not.toHaveBeenCalled();
        expect(mocks.duplicateClipAutomationBatch).toHaveBeenCalledTimes(1);
        expect(mocks.duplicateClipAutomationBatch).toHaveBeenCalledWith({
            copies: [{ sourceClipId: sourceAudio.id, targetClipId: copiedAudio.id, targetTrackId: updatedTrack.id }],
        });
    });

    it('gives a duplicated native plugin its own instance id while inheriting its saved state chunk', () => {
        const source = createTrack({
            id: 'track-source',
            devices: [
                {
                    id: 'device-native',
                    name: 'Reverb',
                    type: 'external-plugin',
                    bypassed: false,
                    parameterValues: {},
                    externalPluginId: 'plugin-abc',
                    externalInstanceId: 'plugin-abc-live',
                    externalStateChunk: 'c2F2ZWQ=',
                },
                {
                    id: 'device-builtin',
                    name: 'EQ',
                    type: 'builtin-eq',
                    bypassed: false,
                    parameterValues: {},
                    externalInstanceId: 'stale-instance',
                },
            ],
            alternatives: [{ id: 'alt-source', name: 'Source alternative', clips: [] }],
            activeAlternativeId: 'alt-source',
        });
        mocks.getTrackById.mockReturnValue(source);
        returnCreatedTrack();

        duplicateTrack(source.id);

        const copiedDevices = requireUpdatedTrack().devices;
        const copiedDevice = requireFirst(copiedDevices, 'copied native device');
        // Must NOT share the source's live host instance — sharing caused capture to be
        // skipped and load-time restores to overwrite one instance, last-writer-wins.
        expect(copiedDevice.externalInstanceId).toMatch(/^plugin-abc-.+/);
        expect(copiedDevice.externalInstanceId).not.toBe('plugin-abc-live');
        // A device that hosts no plugin never carries an instance id.
        expect(copiedDevices[1]?.externalInstanceId).toBeUndefined();
        // But it inherits the plugin binding and the saved state chunk (the sound).
        expect(copiedDevice.externalPluginId).toBe('plugin-abc');
        expect(copiedDevice.externalStateChunk).toBe('c2F2ZWQ=');
        expect(copiedDevice.id).toMatch(/^dev-dup-[0-9a-f-]{36}$/);
        expect(copiedDevice.id).not.toBe('device-native');
    });

    it('copies the MIDI FX chain under fresh ids with distinct fx records', () => {
        const source = createTrack({
            id: 'track-source',
            midiFx: [
                { id: 'fx-arp', name: 'Arpeggiator', type: 'arp', bypassed: false, parameterValues: { rate: 0.25 } },
                { id: 'fx-vel', name: 'Velocity', type: 'velocity', bypassed: true, parameterValues: { scale: 0.5 } },
            ],
            alternatives: [{ id: 'alt-source', name: 'Source alternative', clips: [] }],
            activeAlternativeId: 'alt-source',
        });
        mocks.getTrackById.mockReturnValue(source);
        returnCreatedTrack();

        duplicateTrack(source.id);

        const copied = requireUpdatedTrack().midiFx;
        expect(copied.map(({ id: _id, ...fx }) => fx)).toEqual(source.midiFx.map(({ id: _id, ...fx }) => fx));
        for (const [index, fx] of copied.entries()) {
            expect(fx.id).toMatch(/^midifx-dup-[0-9a-f-]{36}$/);
            expect(fx.id).not.toBe(source.midiFx[index]?.id);
            expect(fx).not.toBe(source.midiFx[index]);
        }
    });

    it('refuses repeated ids minted into every copied collection and rolls back the added track', () => {
        const uuid = 'aaaaaaaa-0000-4000-8000-000000000000';
        const sourceActiveClip = createClip({ id: 'clip-source-active', type: 'midi' });
        const sourceInactiveClip = createClip({ id: 'clip-source-inactive', type: 'midi' });
        const source = createTrack({
            id: 'track-source',
            kind: 'midi',
            activeAlternativeId: 'alt-source-active',
            clips: [sourceActiveClip],
            alternatives: [
                { id: 'alt-source-active', name: 'Source active', clips: [sourceActiveClip] },
                { id: 'alt-source-inactive', name: 'Source inactive', clips: [sourceInactiveClip] },
            ],
            devices: [
                { id: 'device-source-a', name: 'EQ A', type: 'builtin-eq', bypassed: false, parameterValues: {} },
                { id: 'device-source-b', name: 'EQ B', type: 'builtin-eq', bypassed: false, parameterValues: {} },
            ],
            midiFx: [
                { id: 'fx-source-a', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} },
                { id: 'fx-source-b', name: 'Velocity', type: 'velocity', bypassed: false, parameterValues: {} },
            ],
        });
        const initial: TrackState = { tracks: [source], selectedTrackId: source.id, ghostClips: [] };
        const arrangementState = simulateArrangementAddTrack(initial, uuid);
        mocks.getTrackById.mockReturnValue(source);
        vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);

        expect(duplicateTrack(source.id)).toBeNull();

        expect(mocks.addTrack).toHaveBeenCalledOnce();
        expect(mocks.updateTrack).not.toHaveBeenCalled();
        expect(mocks.duplicateMidiClipData).not.toHaveBeenCalled();
        expect(mocks.duplicateClipAutomationBatch).not.toHaveBeenCalled();
        expect(mocks.setTrackState).toHaveBeenCalledOnce();
        expect(arrangementState().tracks).toEqual([source]);
        expect(arrangementState().selectedTrackId).toBe(source.id);
    });

    it.each(['alternative', 'clip', 'device', 'midiFx'] as const)(
        'refuses a minted %s id that collides with an existing entity and rolls back',
        (kind) => {
            const uuid = 'bbbbbbbb-0000-4000-8000-000000000000';
            const prefix = {
                alternative: 'alt-dup-',
                clip: 'clip-dup-',
                device: 'dev-dup-',
                midiFx: 'midifx-dup-',
            }[kind];
            const mintedId = `${prefix}${uuid}`;
            const source = createTrack({
                id: 'track-source',
                kind: 'midi',
                activeAlternativeId: 'alt-source',
                clips: [createClip({ id: 'clip-source', type: 'midi' })],
                alternatives: [{ id: 'alt-source', name: 'Source', clips: [] }],
                devices: [
                    { id: 'device-source', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} },
                ],
                midiFx: [{ id: 'fx-source', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
            });
            let holder: Track;
            if (kind === 'alternative') {
                holder = createTrack({
                    id: 'track-holder',
                    activeAlternativeId: mintedId,
                    alternatives: [{ id: mintedId, name: 'Holder', clips: [] }],
                });
            } else if (kind === 'clip') {
                holder = createTrack({
                    id: 'track-holder',
                    clips: [createClip({ id: mintedId, type: 'midi' })],
                });
            } else if (kind === 'device') {
                holder = createTrack({
                    id: 'track-holder',
                    devices: [
                        { id: mintedId, name: 'Holder EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} },
                    ],
                });
            } else {
                holder = createTrack({
                    id: 'track-holder',
                    midiFx: [{ id: mintedId, name: 'Holder Arp', type: 'arp', bypassed: false, parameterValues: {} }],
                });
            }
            const initial: TrackState = {
                tracks: [source, holder],
                selectedTrackId: source.id,
                ghostClips: [],
            };
            const arrangementState = simulateArrangementAddTrack(initial, uuid);
            mocks.getTrackById.mockReturnValue(source);
            vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);

            expect(duplicateTrack(source.id)).toBeNull();

            expect(mocks.updateTrack).not.toHaveBeenCalled();
            expect(mocks.duplicateMidiClipData).not.toHaveBeenCalled();
            expect(mocks.duplicateClipAutomationBatch).not.toHaveBeenCalled();
            expect(arrangementState().tracks).toEqual([source, holder]);
            expect(arrangementState().selectedTrackId).toBe(source.id);
        }
    );

    it.each(['alternative', 'device'] as const)(
        'refuses a new track initial %s id that collides with the snapshot and rolls back',
        (kind) => {
            const uuid = 'cccccccc-0000-4000-8000-000000000000';
            let initialAlternativeId = 'alt-source';
            if (kind === 'alternative') {
                initialAlternativeId = `alt-${uuid}`;
            }
            const devices: Track['devices'] = [];
            if (kind === 'device') {
                devices.push({
                    id: `dev-synth-${uuid}`,
                    name: 'Existing Synth',
                    type: 'builtin-synth',
                    bypassed: false,
                    parameterValues: {},
                });
            }
            const source = createTrack({
                id: 'track-source',
                kind: 'midi',
                activeAlternativeId: initialAlternativeId,
                alternatives: [{ id: initialAlternativeId, name: 'Source', clips: [] }],
                devices,
            });
            const initial: TrackState = { tracks: [source], selectedTrackId: source.id, ghostClips: [] };
            const arrangementState = simulateArrangementAddTrack(initial, uuid);
            mocks.getTrackById.mockReturnValue(source);
            vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);

            expect(duplicateTrack(source.id)).toBeNull();

            expect(mocks.updateTrack).not.toHaveBeenCalled();
            expect(arrangementState().tracks).toEqual([source]);
            expect(arrangementState().selectedTrackId).toBe(source.id);
        }
    );

    it('still duplicates when a pinned UUID produces distinct prefixed copy ids', () => {
        const uuid = 'dddddddd-0000-4000-8000-000000000000';
        const source = createTrack({
            id: 'track-source',
            kind: 'midi',
            activeAlternativeId: 'alt-source',
            clips: [createClip({ id: 'clip-source', type: 'midi' })],
            alternatives: [{ id: 'alt-source', name: 'Source', clips: [] }],
            devices: [{ id: 'device-source', name: 'EQ', type: 'builtin-eq', bypassed: false, parameterValues: {} }],
            midiFx: [{ id: 'fx-source', name: 'Arp', type: 'arp', bypassed: false, parameterValues: {} }],
        });
        const initial: TrackState = { tracks: [source], selectedTrackId: source.id, ghostClips: [] };
        const arrangementState = simulateArrangementAddTrack(initial, uuid);
        mocks.getTrackById.mockReturnValue(source);
        vi.spyOn(crypto, 'randomUUID').mockReturnValue(uuid);

        const duplicated = duplicateTrack(source.id);

        expect(duplicated?.id).toBe(`track-dup-${uuid}`);
        expect(mocks.updateTrack).toHaveBeenCalledOnce();
        expect(mocks.setTrackState).not.toHaveBeenCalled();
        expect(arrangementState().selectedTrackId).toBe(`track-dup-${uuid}`);
        const copied = requireUpdatedTrack();
        expect(copied.alternatives.map((alternative) => alternative.id)).toEqual([`alt-dup-${uuid}`]);
        expect(copied.clips.map((clip) => clip.id)).toEqual([`clip-dup-${uuid}`]);
        expect(copied.devices.map((device) => device.id)).toEqual([`dev-dup-${uuid}`]);
        expect(copied.midiFx.map((fx) => fx.id)).toEqual([`midifx-dup-${uuid}`]);
    });
});
