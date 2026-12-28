import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { registerDeviceEnginePorts } from '#/app/registerDeviceEnginePorts';
import { deriveVcaMultiplier, resolveEligibleDeviceWriteTarget, trackStore } from '#/modules/Arrangement/stores';
import * as Arrangement from '#/modules/Arrangement/useCases';
import {
    getCompensationDelay,
    getCurrentTime,
    holdWebFallbackDeviceParam,
    isDeviceCarriedByNativeSession,
    scheduleSendAutomation,
    scheduleTrackGain,
    scheduleTrackPan,
    scheduleTrackVcaMultiplier,
    setTrackVcaMultiplier,
    updateDeviceParam,
    updateMidiFxParam,
} from '#/modules/AudioEngine/useCases';
import { automationStore, modulationStore } from '#/modules/Automation/stores';
import {
    applyModulationToEngine,
    getAutomationValueAtBeat,
    isRecordingAutomation,
    resolveAutoMatchValue,
    setModulationDependencies,
} from '#/modules/Automation/useCases';
import { applyFermenterRuntimeParam, setFermenterMappedParam } from '#/modules/Fermenter/useCases';
import { AUTOMATION_SLEW_ALPHA, slewStep } from '#/utils/automationSlew';

import { defaultTransportState } from '../../../../models/TransportState';
import { tempoMapStore } from '../../../../stores/tempoMapStore';
import { transportStore } from '../../../../stores/transportStore';
import { schedulerSession } from '../../../playheadScheduler/schedulerSession';
import { applyAutomation } from '../applyAutomation';
import { applyVcaGains } from '../applyVcaGains';
import { deviceReadBeatByTrack } from '../deviceReadBeatByTrack';

registerDeviceEnginePorts();

vi.mock('#/modules/Arrangement/stores', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/Arrangement/stores')>();
    const trackStore: { value: typeof mod.trackStore.value; subscribe: typeof mod.trackStore.subscribe } = {
        value: { tracks: [], selectedTrackId: null },
        subscribe: vi.fn<typeof mod.trackStore.subscribe>((_callback) => () => {}),
    };
    return {
        ...mod,
        deriveVcaMultiplier: vi.fn(() => 1),
        trackStore,
        resolveEligibleDeviceWriteTarget: vi.fn((deviceId: string) => {
            const owners = trackStore.value?.tracks.filter((candidate) =>
                candidate.devices.some((device) => device.id === deviceId)
            );
            if (!owners || owners.length === 0) {
                return { status: 'missing' };
            }
            if (owners.length !== 1) {
                return { status: 'ineligible' };
            }
            const track = owners[0]!;
            const runtimeKind: unknown = Reflect.get(track, 'kind');
            if (runtimeKind === 'vca') {
                return { status: 'ineligible' };
            }
            return { status: 'eligible', trackId: track.id, deviceId };
        }),
    };
});
vi.mock('#/modules/Automation/stores', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/Automation/stores')>();
    return {
        ...mod,
        automationStore: { value: { lanes: [] } },
    };
});
vi.mock('#/modules/Automation/useCases', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/Automation/useCases')>();
    return {
        ...mod,
        getAutomationValueAtBeat: vi.fn(() => 0.75),
        isRecordingAutomation: vi.fn(() => false),
        resolveAutoMatchValue: vi.fn(({ automationValue }: { automationValue: number }) => ({
            value: automationValue,
            isReleaseStart: false,
        })),
    };
});
vi.mock('#/modules/AudioEngine/useCases', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/AudioEngine/useCases')>();
    return {
        ...mod,
        scheduleSendAutomation: vi.fn(),
        scheduleTrackGain: vi.fn(),
        scheduleTrackPan: vi.fn(),
        scheduleTrackVcaMultiplier: vi.fn(),
        setTrackVcaMultiplier: vi.fn(),
        getCurrentTime: vi.fn(() => 5),
        getCompensationDelay: vi.fn(() => 0),
        holdWebFallbackDeviceParam: vi.fn(),
        isDeviceCarriedByNativeSession: vi.fn(() => false),
        updateDeviceParam: vi.fn(),
        updateMidiFxParam: vi.fn(),
    };
});
vi.mock('#/modules/Fermenter/useCases', async (importOriginal) => {
    const mod = await importOriginal<typeof import('#/modules/Fermenter/useCases')>();
    return {
        ...mod,
        applyFermenterRuntimeParam: vi.fn(),
        setFermenterMappedParam: vi.fn(),
    };
});
type MutableTrackStore = { value: { tracks: unknown[] } };
type MutableAutomationStore = { value: { lanes: unknown[] } };

const mutableTrackStore = trackStore as unknown as MutableTrackStore;
const mutableAutomationStore = automationStore as unknown as MutableAutomationStore;

type SeedDevice = {
    id: string;
    type: string;
    parameterValues: Record<string, number>;
    bypassed?: boolean;
};

const EQ_A = { id: 'eq-a', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } };
const EQ_B = { id: 'eq-b', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } };
const GAIN_A = { id: 'gain-a', type: 'builtin-gain', parameterValues: { 'gain-level': 0 } };
const SPARSE_EQ_B = { ...EQ_B, parameterValues: {} };
type TargetCase = [string, string, SeedDevice[], string?];

function seedDeviceLane(options: {
    devices: SeedDevice[];
    laneParameterId: string;
    trackKind?: string;
    duplicateOwner?: boolean;
}): void {
    const track = {
        id: 'track-1',
        kind: options.trackKind ?? 'audio',
        automationMode: 'read',
        clips: [],
        midiFx: options.duplicateOwner ? [{ id: 'midi-fx', parameterValues: { 'eq-low-gain': 0 } }] : [],
        devices: options.devices,
        sends: [],
    };
    const tracks = options.duplicateOwner ? [track, { ...track, id: 'track-2', midiFx: [] }] : [track];
    mutableTrackStore.value = { tracks };
    mutableAutomationStore.value = {
        lanes: [
            {
                id: 'lane-1',
                trackId: 'track-1',
                parameterId: options.laneParameterId,
                minValue: 0,
                points: [{ beat: 0, value: 0.75 }],
            },
        ],
    };
}

type SnapshotTrack = { devices: SeedDevice[] };

/**
 * Toggle a device's bypass the way the project actually commits one.
 *
 * `bypassDevice` rebuilds every track through `mapAllTracks`, so the store gets
 * a new state object holding a new device object. Setting `bypassed` on the
 * device already inside `trackStore.value` leaves the snapshot identity
 * unchanged — a move no use case makes, and the one that hides whether
 * `applyAutomation` survives a replaced snapshot with its bypass ledger intact.
 */
function commitBypass(deviceId: string, bypassed: boolean): void {
    const tracks = mutableTrackStore.value.tracks as SnapshotTrack[];
    mutableTrackStore.value = {
        tracks: tracks.map((track) => ({
            ...track,
            devices: track.devices.map((device) => (device.id === deviceId ? { ...device, bypassed } : device)),
        })),
    };
}

/**
 * Replace the track snapshot with a different device list, the way any project
 * edit that adds or removes a device commits one — a new state object holding
 * new device objects, which is what `mapAllTracks` produces.
 */
function replaceDevices(devices: SeedDevice[]): void {
    const tracks = mutableTrackStore.value.tracks as SnapshotTrack[];
    mutableTrackStore.value = { tracks: tracks.map((track) => ({ ...track, devices })) };
}

/** One device carrying two lanes of its own, which is what a plugin usually looks like. */
function seedTwoLanesOnOneDevice(device: SeedDevice): void {
    mutableTrackStore.value = {
        tracks: [
            {
                id: 'track-1',
                kind: 'audio',
                automationMode: 'read',
                clips: [],
                midiFx: [],
                devices: [device],
                sends: [],
            },
        ],
    };
    mutableAutomationStore.value = {
        lanes: Object.keys(device.parameterValues).map((paramId) => ({
            id: `lane-${paramId}`,
            trackId: 'track-1',
            parameterId: `${device.id}:${paramId}`,
            minValue: 0,
            points: [{ beat: 0, value: 0.75 }],
        })),
    };
}

function getEqLowGainRange(deviceType: string, paramId: string) {
    if (deviceType === 'builtin-eq' && paramId === 'eq-low-gain') {
        return { min: 0, max: 1000, defaultValue: 0, automatable: true };
    }
    return null;
}

function quantiseIdentity({ value }: { value: number }): number {
    return value;
}

describe('applyAutomation', () => {
    beforeEach(() => {
        schedulerSession.generation += 1;
        vi.clearAllMocks();
        // Re-arm the mocked value-at-beat after clearAllMocks resets it.
        vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.75);
        vi.mocked(isRecordingAutomation).mockReturnValue(false);
        vi.mocked(getCurrentTime).mockReturnValue(5);
        vi.mocked(getCompensationDelay).mockReturnValue(0);
        vi.mocked(deriveVcaMultiplier).mockReturnValue(1);
        vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(false);
        // #4684: the tempo map is a real (unmocked) singleton shared across
        // every case in this file; reset it so a case that mutates it cannot
        // leak into the next regardless of run order.
        tempoMapStore.set({ changes: [] });
        // The same is true of the transport region and the scheduler's last
        // seam instant: a case that leaves either standing would map-back the
        // next case's compensated reads (#4784).
        transportStore.set(null);
        schedulerSession.lastLoopSeamAudioTime = null;
    });

    it('keeps the existing internal-key law conjunctive with descriptor membership', () => {
        seedDeviceLane({ devices: [EQ_A], laneParameterId: `${EQ_A.id}:eq-low-gain` });
        const law = vi.spyOn(Arrangement, 'isDeviceParameterAutomatable').mockReturnValue(false);
        try {
            applyAutomation(0);
            expect(updateDeviceParam).not.toHaveBeenCalled();
        } finally {
            law.mockRestore();
        }
    });

    it('should export applyAutomation', () => {
        expect(applyAutomation).toBeDefined();
        expect(typeof applyAutomation).toBe('function');
    });

    it.each([
        [-1, -50],
        [0, 0],
        [1, 50],
    ])('maps canonical pan automation value %s to engine pan %s', (value, expectedPan) => {
        seedDeviceLane({ devices: [], laneParameterId: 'pan' });
        vi.mocked(getAutomationValueAtBeat).mockReturnValue(value);

        applyAutomation(0);

        expect(scheduleTrackPan).toHaveBeenCalledWith('track-1', expectedPan, 5);
    });

    it('schedules a send lane on the compensated live clock without changing its tap', () => {
        seedDeviceLane({ devices: [], laneParameterId: 'send:bus-hall' });
        const track = mutableTrackStore.value.tracks[0] as {
            sends: Array<{ busId: string; level: number; preFader: boolean }>;
        };
        track.sends = [{ busId: 'bus-hall', level: 0.5, preFader: true }];
        vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.5 * 10 ** (-3 / 20));
        vi.mocked(getCompensationDelay).mockReturnValue(0.05);

        applyAutomation(16);

        expect(scheduleSendAutomation).toHaveBeenCalledWith('track-1', 'bus-hall', 0.5 * 10 ** (-3 / 20), 5.05);
        expect(scheduleTrackGain).not.toHaveBeenCalled();
        expect(scheduleTrackPan).not.toHaveBeenCalled();
    });

    it('routes a canonical Fermenter lane through the runtime-only mapped use-case', () => {
        seedDeviceLane({
            devices: [{ id: 'device-f1', type: 'fermenter', parameterValues: { filterCutoff: 0 } }],
            laneParameterId: 'device-f1:filterCutoff',
        });

        // The per-param exponential slew only dispatches once the smoothed value
        // moves past SLEW_EPSILON, so drive two ticks with a changing target.
        vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
        applyAutomation(0);
        applyAutomation(1);

        // The Fermenter contract use-case receives the BARE camelCase id; it owns
        // the camelCase→snake_case (`filterCutoff`→`cutoff`) DSP mapping that the
        // UI bridge applies, so the param reaches the engine instead of hitting
        // Rust's silent no-op arm.
        expect(applyFermenterRuntimeParam).toHaveBeenCalledTimes(1);
        expect(applyFermenterRuntimeParam).toHaveBeenCalledWith(
            expect.objectContaining({ deviceId: 'device-f1', paramId: 'filterCutoff' })
        );
        expect(setFermenterMappedParam).not.toHaveBeenCalled();
        // It must NOT forward the prefixed id straight to the raw engine call.
        expect(updateDeviceParam).not.toHaveBeenCalled();
    });

    it('strips the device-type prefix before forwarding a non-Fermenter device param', () => {
        // The prefix mismatch is generic to all device-param automation, not just
        // Fermenter — a builtin EQ band lane must reach updateDeviceParam with the
        // bare param id, never the prefixed `builtin-eq:eq-low-gain`.
        seedDeviceLane({
            devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
            laneParameterId: 'builtin-eq:eq-low-gain',
        });

        vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
        applyAutomation(0);
        applyAutomation(1);

        // Two writes: the scope-entry tick (#4741) writes the opening value,
        // the moving tick writes the glide — both through the stripped id.
        expect(updateDeviceParam).toHaveBeenCalledTimes(2);
        expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', expect.any(Number));
        expect(setFermenterMappedParam).not.toHaveBeenCalled();
    });

    it.each<TargetCase>([
        ['canonical duplicate type', 'eq-b:eq-low-gain', [EQ_A, EQ_B], 'eq-b'],
        ['unique bare', 'eq-low-gain', [EQ_A, GAIN_A], 'eq-a'],
        ['ambiguous type', 'builtin-eq:eq-low-gain', [EQ_A, EQ_B]],
        ['sparse duplicate type', 'builtin-eq:eq-low-gain', [EQ_A, SPARSE_EQ_B]],
        ['ambiguous bare', 'eq-low-gain', [EQ_A, EQ_B]],
        ['wrong canonical owner', 'gain-a:eq-low-gain', [EQ_A, GAIN_A]],
        ['track gain', 'gain', [], 'gain'],
        ['track pan', 'pan', [], 'pan'],
        ['duplicate owner MIDI collision', 'eq-low-gain', [EQ_A], 'midi'],
    ])('resolves %s target safely', (_name, laneParameterId, devices, expectedTarget) => {
        seedDeviceLane({ devices, laneParameterId, duplicateOwner: expectedTarget === 'midi' });
        vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
        applyAutomation(0);
        applyAutomation(1);

        if (expectedTarget === 'gain' || expectedTarget === 'pan') {
            const setter = expectedTarget === 'gain' ? scheduleTrackGain : scheduleTrackPan;
            expect(setter).toHaveBeenCalledWith('track-1', expectedTarget === 'gain' ? 0.75 : 37.5, 5);
            return;
        }
        if (expectedTarget && expectedTarget !== 'midi') {
            expect(vi.mocked(updateDeviceParam).mock.calls[0]?.[1]).toBe(expectedTarget);
            expect(resolveEligibleDeviceWriteTarget).toHaveBeenCalledTimes(2);
            return;
        }
        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(updateMidiFxParam).not.toHaveBeenCalled();
    });

    it('does not send device automation for an ineligible runtime VCA owner', () => {
        seedDeviceLane({
            devices: [{ id: 'forbidden-device', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
            laneParameterId: 'builtin-eq:eq-low-gain',
            trackKind: 'vca',
        });

        vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
        applyAutomation(0);
        applyAutomation(1);

        expect(updateDeviceParam).not.toHaveBeenCalled();
        expect(setFermenterMappedParam).not.toHaveBeenCalled();
    });

    describe('RT-5 compensation-aligned, sample-accurate gain/pan scheduling', () => {
        it('schedules a gain lane at getCurrentTime() when the track carries no PDC (aligned to the musical position)', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            vi.mocked(getCurrentTime).mockReturnValue(12);
            vi.mocked(getCompensationDelay).mockReturnValue(0);

            applyAutomation(0);

            expect(scheduleTrackGain).toHaveBeenCalledWith('track-1', 0.75, 12);
        });

        it('delays the gain write by getCompensationDelay so it lands on the same clock as the compensated audio', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            vi.mocked(getCurrentTime).mockReturnValue(12);
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);

            applyAutomation(0);

            // Before RT-5 this landed at getCurrentTime() (12), leading the
            // compensated audio by the track latency; it must now be shifted by
            // exactly the compensation delay.
            expect(scheduleTrackGain).toHaveBeenCalledWith('track-1', 0.75, 12.25);
            expect(scheduleTrackGain).not.toHaveBeenCalledWith('track-1', 0.75, 12);
        });

        it('shifts pan by the same compensation delay', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'pan' });
            vi.mocked(getCurrentTime).mockReturnValue(4);
            vi.mocked(getCompensationDelay).mockReturnValue(0.5);
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(1);

            applyAutomation(0);

            // canonical pan 1 → engine pan 50, landing at now + compensation.
            expect(scheduleTrackPan).toHaveBeenCalledWith('track-1', 50, 4.5);
        });

        it('reads getCompensationDelay once per track across gain and pan lanes in one tick', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            mutableAutomationStore.value.lanes.push({
                id: 'lane-2',
                trackId: 'track-1',
                parameterId: 'pan',
                minValue: 0,
                points: [{ beat: 0, value: 0.75 }],
            });

            applyAutomation(0);

            expect(getCompensationDelay).toHaveBeenCalledTimes(1);
            expect(getCompensationDelay).toHaveBeenCalledWith('track-1', undefined, undefined, { livePass: true });
        });

        it('shares a maximum only within each tick while scheduling current delays', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain', duplicateOwner: true });
            mutableAutomationStore.value.lanes.push({
                id: 'lane-2',
                trackId: 'track-2',
                parameterId: 'pan',
                minValue: 0,
                points: [{ beat: 0, value: 0.75 }],
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            applyAutomation(0);
            const firstCalls = vi.mocked(getCompensationDelay).mock.calls;
            expect(firstCalls).toHaveLength(2);
            expect(firstCalls[0]![3]).toBe(firstCalls[1]![3]);
            const firstPass = firstCalls[0]![3];
            expect(scheduleTrackGain).toHaveBeenCalledWith('track-1', 0.75, 5.25);
            expect(scheduleTrackPan).toHaveBeenCalledWith('track-2', 37.5, 5.25);

            vi.mocked(getCompensationDelay).mockClear();
            vi.mocked(getCompensationDelay).mockReturnValue(0.5);
            applyAutomation(0);
            const secondCalls = vi.mocked(getCompensationDelay).mock.calls;
            expect(secondCalls).toHaveLength(2);
            expect(secondCalls[0]![3]).toBe(secondCalls[1]![3]);
            expect(secondCalls[0]![3]).not.toBe(firstPass);
            expect(scheduleTrackGain).toHaveBeenLastCalledWith('track-1', 0.75, 5.5);
            expect(scheduleTrackPan).toHaveBeenLastCalledWith('track-2', 37.5, 5.5);
        });

        it('writes the raw member gain to faderNode without folding VCA multiplier into the fader', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            vi.mocked(getCurrentTime).mockReturnValue(2);
            vi.mocked(getCompensationDelay).mockReturnValue(0);
            vi.mocked(deriveVcaMultiplier).mockReturnValue(0.5);

            applyAutomation(0);

            // VCA scaling lives on the dedicated post-fader `vcaGainNode`, so
            // member gain automation drives `faderNode` with the raw lane gain.
            expect(scheduleTrackGain).toHaveBeenCalledWith('track-1', 0.75, 2);
        });

        it('returns the gain-owned track ids so applyVcaGains defers to the composed write', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });

            const owned = applyAutomation(0);

            expect(owned.has('track-1')).toBe(true);
        });

        it('does not claim gain ownership for a pan-only lane', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'pan' });

            const owned = applyAutomation(0);

            expect(owned.has('track-1')).toBe(false);
        });
    });

    describe('#4684 device automation reads the compensated beat', () => {
        it('reads a device lane one compensation delay behind the playhead, carrying the pre-step value until the compensated beat crosses it', () => {
            // Track compensation 0.25s = 0.5 beat at 120 BPM (the real
            // tempoMapStore/transportStore defaults: changes=[], tempo=120).
            // A discontinuity epoch bump before each tick forces the device
            // branch's slew to pass the curve value straight through, so the
            // asserted write is the exact curve value rather than a partial glide.
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 4 ? 0 : 1));

            // Establish this case's own discontinuity baseline instead of
            // relying on `automationState.lastDiscontinuityEpoch` already
            // being set by an earlier case in the file: that module-private
            // state starts `undefined`, and the first-ever apply call never
            // treats itself as a discontinuity (the `!== undefined` guard in
            // applyAutomation.ts), so without this seed tick the case passes
            // only when it runs after another case has already applied once.
            // Filtered alone (`-t 4684`) it was the very first apply of the
            // module and failed.
            schedulerSession.discontinuityEpoch = 100;
            applyAutomation(0);

            schedulerSession.discontinuityEpoch = 101;
            applyAutomation(4.25);
            // Compensated beat: secondsBetweenBeats(4.25 beats@120bpm)=2.125s,
            // minus 0.25s compensation = 1.875s → 3.75 beat (< 4 → pre-step 0).
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', 3.75);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 0);

            schedulerSession.discontinuityEpoch = 102;
            applyAutomation(4.5);
            // 4.5 beats = 2.25s, minus 0.25s = 2.0s → 4.0 beat (>= 4 → post-step 1).
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', 4);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 1);
        });

        it('keeps reading a gain lane at the playhead beat on the same compensated track', () => {
            // Same non-zero compensation as the device-lane case above, but the
            // gain family is scheduled ahead instead of read behind: it must
            // keep reading currentBeat unchanged, unlike the device lane.
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            vi.mocked(getCurrentTime).mockReturnValue(12);
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.75);

            applyAutomation(4.25);

            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', 4.25);
            expect(scheduleTrackGain).toHaveBeenCalledWith('track-1', 0.75, 12.25);
        });

        it('reads the backdated material behind the landing beat right after a landing, never clamped to the landing beat', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 4 ? 0 : 1));

            // Baseline tick establishes this case's own discontinuity epoch —
            // see the order-independence comment on the first case above.
            schedulerSession.discontinuityEpoch = 199;
            applyAutomation(0);

            // The scheduler just landed (play/resume, seek while playing, loop
            // wrap, or follow-action jump) on beat 4: `scheduleAudioClips.ts`
            // backdates a clip spanning that beat by the 0.25s (0.5 beat @ 120
            // BPM) compensation, so the audio entering the devices right after
            // the landing is the backdated 3.75, not the landing beat itself.
            schedulerSession.discontinuityEpoch = 200;
            applyAutomation(4.25);
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', 3.75);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 0);
        });

        it('advances past the step once the compensated read crosses it after a landing', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 4 ? 0 : 1));

            schedulerSession.discontinuityEpoch = 210;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 211;
            applyAutomation(4.25);

            // 4.6 beats = 2.3s, minus the 0.25s compensation = 2.05s -> 4.1 beat
            // (>= 4 -> post-step 1): the compensated read has now crossed the step.
            schedulerSession.discontinuityEpoch = 212;
            applyAutomation(4.6);
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', 4.1);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 1);
        });

        it('reads behind the landing beat on the landing tick itself when the playhead lands exactly on it', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 4 ? 0 : 1));

            schedulerSession.discontinuityEpoch = 220;
            applyAutomation(0);

            // The landing (a jump or a fresh play/resume) puts the playhead
            // exactly on beat 4. The audio entering the devices on this very
            // tick is still the backdated 3.5 (4 - 0.5 beat); clamping to the
            // landing beat would read ahead of what is actually sounding.
            schedulerSession.discontinuityEpoch = 221;
            applyAutomation(4);
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', 3.5);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 0);
        });

        it('holds the compensated read at the arrangement start when a landing falls inside the compensation window, never reading a negative beat', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 4 ? 0 : 1));

            // A landing at beat 0.1 (0.05s) minus the 0.25s compensation is
            // negative — the arrangement-start hold clamps the read to 0
            // instead of reading before the arrangement even started.
            schedulerSession.discontinuityEpoch = 230;
            applyAutomation(0.1);
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', 0);
        });

        it('reads the compensated beat through the tempo map instead of a constant-tempo approximation', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            // Only the beats between the tempo-map-correct read and the
            // constant-tempo approximation disagree, so a regression that swaps
            // the map-aware conversion for `currentBeat - compensation * tempo /
            // 60` still passes every other assertion in this file and is caught
            // only here.
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 3.75 ? 0 : 1));

            // Explicit 120 BPM anchor at beat 0, then 60 BPM from beat 4 (curve
            // 'instant'): a non-empty tempo map governs its own start from its
            // first change, ignoring `defaultTempo` entirely, so the 120 BPM
            // region needs its own change rather than relying on the fallback.
            // currentBeat 4.1 is 2s (beats 0-4 @ 120 BPM) + 0.1s (0.1 beat @ 60
            // BPM) = 2.1s of playhead time. Minus the 0.25s compensation = 1.85s,
            // which falls back inside the 120 BPM region (< 2s): 1.85 * 2 = 3.7
            // beat — the correct, tempo-map-aware compensated read.
            //
            // The constant-tempo approximation instead divides the whole
            // compensation window by the tempo governing the CURRENT beat (60
            // BPM): 4.1 - 0.25 * 60 / 60 = 3.85 beat — past the 3.75 boundary,
            // and wrongly read as the post-step value.
            tempoMapStore.set({
                changes: [
                    { id: 'tempo-change-0', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'tempo-change-1', beat: 4, tempo: 60, curve: 'instant' },
                ],
            });

            schedulerSession.discontinuityEpoch = 300;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 301;
            applyAutomation(4.1);

            // Binary-search floating point lands a hair off exact 3.7; the
            // disagreement with the naive formula's 3.85 is what matters.
            const readBeat = vi.mocked(getAutomationValueAtBeat).mock.calls.at(-1)?.[1];
            expect(readBeat).toBeCloseTo(3.7, 9);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 0);
        });

        // #4784 — across a live loop wrap the dying pass's tail is what a
        // compensated track is fed for the first `compensation` seconds: the
        // fence now spares it (schedulerSession) and the wrap-floor in
        // scheduleAudioClips holds the incoming pass until it is done. The read
        // must follow that material — mapped back across the region — rather
        // than the wrapped-domain beat, which sits before loopStart in that
        // window and names material nothing plays.
        it('maps the compensated read back across a fresh loop wrap onto the dying pass for the first compensation window', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getCurrentTime).mockReturnValue(10.1);
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 7 ? 0 : 1));
            transportStore.set({ ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 8 });
            // The seam the scheduler just crossed: the published beat is 0.1 s
            // (0.2 beats at 120 BPM) past loopStart, and the dying tail is fed
            // for another 0.15 s of the 0.25 s compensation window.
            schedulerSession.lastLoopSeamAudioTime = 10;

            schedulerSession.discontinuityEpoch = 500;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 501;
            applyAutomation(4.2);

            // Wrapped-domain read: 4.2 beats = 2.1 s − 0.25 s = 1.85 s → 3.7,
            // before loopStart — exactly the window in which the dying tail is
            // what the track is fed. Mapped back across the 4-beat region: 7.7.
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', expect.closeTo(7.7, 9));
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 1);
        });

        it('keeps the wrapped-domain read once the compensation window has carried the pass boundary', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            // 0.4 s after the seam: past the 0.25 s window, so the incoming
            // pass is what the track is fed and the plain wrapped-domain read
            // stands.
            vi.mocked(getCurrentTime).mockReturnValue(10.4);
            transportStore.set({ ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 8 });
            schedulerSession.lastLoopSeamAudioTime = 10;

            schedulerSession.discontinuityEpoch = 510;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 511;
            applyAutomation(4.8);

            // 4.8 beats = 2.4 s − 0.25 s = 2.15 s → 4.3, already at or past
            // loopStart — no map-back in either the window or out of it.
            expect(getAutomationValueAtBeat).toHaveBeenCalledWith('lane-1', expect.closeTo(4.3, 9));
        });

        // #4784 review — the wrap-back must follow the dying tail through the
        // tempo map, not add the region's beat span: with a tempo change inside
        // the region, the beat-space addition names a beat half a compensation
        // window away from the material the track is actually fed.
        it('maps the wrap-back through the tempo map in seconds when a tempo change sits inside the region', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.5);
            vi.mocked(getCurrentTime).mockReturnValue(10.1);
            // The two mappings disagree: the beat-space region-span addition
            // lands on 7.2, the seconds-mapped read on 7.6 — the boundary below
            // separates them.
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 7.4 ? 0 : 1));

            // 120 BPM to beat 6, 60 after — the change sits inside [4, 8].
            tempoMapStore.set({
                changes: [
                    { id: 'tempo-change-0', beat: 0, tempo: 120, curve: 'instant' },
                    { id: 'tempo-change-1', beat: 6, tempo: 60, curve: 'instant' },
                ],
            });
            transportStore.set({ ...defaultTransportState, isLooping: true, loopStart: 4, loopEnd: 8 });
            schedulerSession.lastLoopSeamAudioTime = 10;

            schedulerSession.discontinuityEpoch = 600;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 601;
            applyAutomation(4.2);

            // Wrapped-domain read: 4.2 beats = 2.1 s − 0.5 s = 1.6 s → 3.2,
            // before loopStart — inside the compensation window. The chain entry
            // sits 0.5 s behind the clock: 0.4 s before the seam at 60 BPM is
            // 0.4 beats, so the dying tail the track is fed is beat 7.6 — not
            // 7.2, the beat-space span addition.
            const readBeat = vi.mocked(getAutomationValueAtBeat).mock.calls.at(-1)?.[1];
            expect(readBeat).toBeCloseTo(7.6, 9);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 1);
        });

        // #4784 review — a region that begins at the arrangement origin made
        // the wrap-back gate dead: the compensated read is clamped with
        // Math.max(0, …) upstream, so at loopStart 0 the clamped beat could
        // never sit below loopStart and the gate never fired. The gate reads
        // the UNCLAMPED compensated read instead, so a region at [0, 8] maps
        // back onto the dying pass exactly as a region at [4, 8] does.
        it('maps the wrap-back across a region starting at beat 0, whose clamped read can never sit below loopStart', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);
            vi.mocked(getCurrentTime).mockReturnValue(10.1);
            vi.mocked(getAutomationValueAtBeat).mockImplementation((_laneId, beat) => (beat < 7 ? 0 : 1));
            transportStore.set({ ...defaultTransportState, isLooping: true, loopStart: 0, loopEnd: 8 });
            // The seam the scheduler just crossed: the published beat is 0.1 s
            // (0.2 beats at 120 BPM) past loopStart 0, and the dying tail is
            // fed for another 0.15 s of the 0.25 s compensation window.
            schedulerSession.lastLoopSeamAudioTime = 10;

            schedulerSession.discontinuityEpoch = 700;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 701;
            applyAutomation(0.2);

            // Wrapped-domain read: 0.2 beats = 0.1 s − 0.25 s = −0.15 s, which
            // the clamp pins to beat 0 — indistinguishable from loopStart for a
            // gate comparing the clamped value. The unclamped read is what
            // crosses the gate, and the mapped read follows the dying tail:
            // 0.15 s before the seam at 120 BPM is 0.3 beats → 7.7.
            const readBeat = vi.mocked(getAutomationValueAtBeat).mock.calls.at(-1)?.[1];
            expect(readBeat).toBeCloseTo(7.7, 9);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 1);
        });

        it('gates a clip-owned device lane on the compensated beat, not the playhead beat, so it does not fire before the clip audio has reached the device', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });
            (mutableTrackStore.value.tracks as Array<{ clips: unknown[] }>)[0]!.clips = [
                { id: 'clip-1', startBeat: 4, endBeat: 8 },
            ];
            (mutableAutomationStore.value.lanes as Array<{ clipId?: string }>)[0]!.clipId = 'clip-1';
            vi.mocked(getCompensationDelay).mockReturnValue(0.25);

            schedulerSession.discontinuityEpoch = 400;
            applyAutomation(0);

            // Playhead beat 4.25 is inside the clip, but the compensated beat the
            // device family actually reads (4.25 - 0.5 = 3.75) is not: the clip's
            // own audio has not reached the device yet at this tick.
            schedulerSession.discontinuityEpoch = 401;
            applyAutomation(4.25);
            expect(updateDeviceParam).not.toHaveBeenCalled();
            // The clip gate skipped this lane, but its compensated read beat
            // must still land in deviceReadBeatByTrack (#4684) so modulation
            // agrees this track wrote nothing this tick, rather than falling
            // back to the raw playhead beat and reading a value applyAutomation
            // itself never wrote.
            expect(deviceReadBeatByTrack.get('track-1')).toBeCloseTo(3.75);

            // Playhead beat 4.75 -> compensated beat 4.25, now inside the clip.
            schedulerSession.discontinuityEpoch = 402;
            applyAutomation(4.75);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', expect.any(Number));
        });

        it('records the compensated read beat for every compensated track, gain-only or lane-less included (#4790)', () => {
            // #4684: this is the hand-off applyModulationToEngine reads so its
            // own clip gate and curve read agree with this pass's clock. #4790
            // widened the seeding from "tracks with a device-family lane" to
            // "tracks with device compensation", lane or no lane: a compensated
            // track without a qualifying lane has no other source for its
            // modulators' read beat, and a gain-only track's own devices still
            // sit behind the same delay.
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                        sends: [],
                    },
                    {
                        id: 'track-2',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [],
                        sends: [],
                    },
                    {
                        id: 'track-3',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [],
                        sends: [],
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-1',
                        trackId: 'track-1',
                        parameterId: 'builtin-eq:eq-low-gain',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                    {
                        id: 'lane-gain-2',
                        trackId: 'track-2',
                        parameterId: 'gain',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };
            vi.mocked(getCompensationDelay).mockImplementation((trackId: string) => (trackId === 'track-3' ? 0 : 0.25));

            // 4.25 beats @ 120 BPM = 2.125s, minus 0.25s compensation = 1.875s
            // -> 3.75 beat (same conversion as the case above).
            applyAutomation(4.25);

            expect(deviceReadBeatByTrack.get('track-1')).toBeCloseTo(3.75);
            expect(deviceReadBeatByTrack.get('track-2')).toBeCloseTo(3.75);
            // No compensation, no entry: the playhead beat is the right clock.
            expect(deviceReadBeatByTrack.has('track-3')).toBe(false);
        });

        it('drops a track from deviceReadBeatByTrack on the tick its device lane stops driving', () => {
            // #4684: the map is cleared and rebuilt every tick (see
            // deviceReadBeatByTrack.ts), so a track with no currently-driving
            // device-family lane must not carry a stale entry from an earlier
            // tick forward.
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                laneParameterId: 'builtin-eq:eq-low-gain',
            });

            applyAutomation(4.25);
            expect(deviceReadBeatByTrack.has('track-1')).toBe(true);

            // The track stops recording this lane: it stops driving before the
            // read-beat record is reached this tick.
            (mutableAutomationStore.value.lanes as Array<{ enabled?: boolean }>)[0]!.enabled = false;
            applyAutomation(40);

            expect(deviceReadBeatByTrack.has('track-1')).toBe(false);
        });
    });

    // #4790: the map was seeded only in applyAutomation's lane loop, so a
    // track with device compensation but no qualifying automation lane — the
    // issue's shape, an LFO with no automation beneath it — had no entry, and
    // applyModulationToEngine evaluated its modulators on that track at the
    // raw playhead, D beats ahead of the audio they shape. These cases run the
    // real hand-off: applyAutomation seeds, applyModulationToEngine reads.
    describe('#4790 a compensated track with no automation lane still times its modulators', () => {
        const LFO_DEVICE = { id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } };

        function seedLanelessCompensatedTrack(): void {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [LFO_DEVICE],
                        sends: [],
                    },
                ],
            };
            // No automation lanes anywhere: the old seeding never wrote an
            // entry for this track.
            mutableAutomationStore.value = { lanes: [] };
        }

        // Square LFO, period 4: high on [0, 2), low on [2, 4). With amount 0.5
        // over the 0..1000 parameter range on the device's 0 base, the written
        // value reads the phase directly: 500 on the high half, 0 on the low.
        function seedSquareLfo(): void {
            modulationStore.set({
                modulators: [
                    {
                        id: 'lfo-4790',
                        name: 'LFO',
                        trackId: 'track-1',
                        kind: 'lfo',
                        config: { kind: 'lfo', waveform: 'square', rate: 4, sync: true, phase: 0, depth: 1 },
                        mappings: [
                            {
                                targetTrackId: 'track-1',
                                targetDeviceId: 'device-eq1',
                                targetParamId: 'eq-low-gain',
                                amount: 0.5,
                            },
                        ],
                        enabled: true,
                    },
                ],
            });
            setModulationDependencies({
                updateDeviceParam,
                getPluginParamRange: getEqLowGainRange,
                quantiseValue: quantiseIdentity,
            });
        }

        afterEach(() => {
            modulationStore.set({ modulators: [] });
        });

        it('seeds the compensated read beat for a lane-less track with device compensation', () => {
            seedLanelessCompensatedTrack();
            vi.mocked(getCompensationDelay).mockReturnValue(0.5);

            // 2.5 beats @ 120 BPM = 1.25s, minus the 0.5s compensation = 0.75s
            // → 1.5 beats.
            applyAutomation(2.5);

            expect(deviceReadBeatByTrack.get('track-1')).toBeCloseTo(1.5);
        });

        it('lands a square LFO edge mapped onto that track at the compensated beat, not the playhead', () => {
            seedLanelessCompensatedTrack();
            seedSquareLfo();
            vi.mocked(getCompensationDelay).mockReturnValue(0.5);

            applyAutomation(2.5);
            applyModulationToEngine(2.5, undefined, new Map(), { deviceReadBeats: deviceReadBeatByTrack });

            // Playhead 2.5 is past the square's falling edge at beat 2 (low
            // half); the compensated read beat 1.5 is still before it (high
            // half) — the edge must land at the beat whose audio the device is
            // actually fed.
            expect(updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', expect.closeTo(500));
        });
    });

    describe('early-exit and lane-filtering branches', () => {
        it('returns an empty set and schedules nothing when automationStore.value is null', () => {
            mutableAutomationStore.value = null as unknown as { lanes: unknown[] };

            const owned = applyAutomation(0);

            expect(owned).toEqual(new Set());
            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('skips a lane with no points', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            (mutableAutomationStore.value.lanes as Array<{ points: unknown[] }>)[0]!.points = [];

            applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('skips a lane whose track is absent from the track index', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            (mutableAutomationStore.value.lanes as Array<{ trackId: string }>)[0]!.trackId = 'missing-track';

            applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('skips a lane whose track has automationMode off', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            (mutableTrackStore.value.tracks as Array<{ automationMode: string }>)[0]!.automationMode = 'off';

            applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('skips a clip-scoped lane when the clip is missing from the track', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            (mutableAutomationStore.value.lanes as Array<{ clipId?: string }>)[0]!.clipId = 'absent-clip';

            applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('skips a clip-scoped lane when the current beat falls before the clip', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            (mutableTrackStore.value.tracks as Array<{ clips: unknown[] }>)[0]!.clips = [
                { id: 'clip-1', startBeat: 4, endBeat: 8 },
            ];
            (mutableAutomationStore.value.lanes as Array<{ clipId?: string }>)[0]!.clipId = 'clip-1';

            applyAutomation(0); // beat 0 < clip startBeat 4

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('skips a clip-scoped lane when the current beat falls after the clip', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            (mutableTrackStore.value.tracks as Array<{ clips: unknown[] }>)[0]!.clips = [
                { id: 'clip-1', startBeat: 4, endBeat: 8 },
            ];
            (mutableAutomationStore.value.lanes as Array<{ clipId?: string }>)[0]!.clipId = 'clip-1';

            applyAutomation(10); // beat 10 > clip endBeat 8

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('applies a clip-scoped lane when the beat is within the clip range', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            (mutableTrackStore.value.tracks as Array<{ clips: unknown[] }>)[0]!.clips = [
                { id: 'clip-1', startBeat: 4, endBeat: 8 },
            ];
            (mutableAutomationStore.value.lanes as Array<{ clipId?: string }>)[0]!.clipId = 'clip-1';

            applyAutomation(6); // 4 <= 6 <= 8

            expect(scheduleTrackGain).toHaveBeenCalledWith('track-1', expect.any(Number), expect.any(Number));
        });

        it('skips a lane currently being recorded', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            vi.mocked(isRecordingAutomation).mockReturnValue(true);

            applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('skips a lane whose resolved value at the beat is null', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(null);

            applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });

        it('tolerates an absent trackStore.value (empty index, no scheduling)', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            mutableTrackStore.value = undefined as unknown as { tracks: unknown[] };

            applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
        });
    });

    describe('gain dB conversion', () => {
        it('converts a dB gain lane (minValue < 0) to linear via 10^(value/20)', () => {
            seedDeviceLane({ devices: [], laneParameterId: 'gain' });
            // minValue < 0 marks the lane as dB-domain.
            (mutableAutomationStore.value.lanes as Array<{ minValue: number }>)[0]!.minValue = -60;
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(-6); // ≈ 0.501
            vi.mocked(getCurrentTime).mockReturnValue(0);
            vi.mocked(getCompensationDelay).mockReturnValue(0);

            applyAutomation(0);

            expect(scheduleTrackGain).toHaveBeenCalledWith('track-1', 10 ** (-6 / 20), 0);
        });
    });

    describe('device-param edge branches', () => {
        it('skips a lane whose resolved parameter id is empty (bare ":" target)', () => {
            seedDeviceLane({
                devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                // "device-eq1:" → getDeviceAutomationParameterId returns null → continue.
                laneParameterId: 'device-eq1:',
            });

            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).not.toHaveBeenCalled();
        });

        it('skips when resolveDeviceAutomationTargetIndex returns UNRESOLVED (ambiguous duplicate type)', () => {
            // Two EQs that both accept the param, no owner prefix → ambiguous.
            seedDeviceLane({
                devices: [EQ_A, EQ_B],
                laneParameterId: 'eq-low-gain',
            });

            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).not.toHaveBeenCalled();
        });

        // The native session stamps a carried device's parameters from the
        // engine's own queue, block-accurately and ahead of the playhead
        // (#3568). The tick-grid IPC write is then a second, later writer on one
        // parameter: it lands after the stamp it duplicates and drags the value
        // back to where the curve was a tick ago.
        it.each([
            [true, 0],
            // Two: the scope-entry tick (#4741) and the moving tick both
            // reach the uncarried full door.
            [false, 2],
        ])(
            'writes a moving device parameter over IPC only while the native session is not carrying it (carried: %s)',
            (carried, expectedWrites) => {
                seedDeviceLane({
                    devices: [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                    laneParameterId: 'device-eq1:eq-low-gain',
                });
                vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(carried);

                vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
                applyAutomation(0);
                applyAutomation(1);

                expect(updateDeviceParam).toHaveBeenCalledTimes(expectedWrites);
                // The gate asks whether the *device on this lane's track* is
                // carried. Handing the two ids the other way round asks about a
                // track named by a device id, which no session ever carries —
                // so every carried device would keep its doubled IPC writer.
                expect(isDeviceCarriedByNativeSession).toHaveBeenCalledWith('track-1', 'device-eq1', 'signal-path');
            }
        );

        it('restates a carried device’s parameter once when it comes back from bypass, and not again', () => {
            // The engine drops a stamp due at a bypassed effect, so a plugin
            // switched back in holds whatever it held before the bypass — and a
            // curve sitting still stamps nothing to correct it. This one write
            // is the exception the carried gate makes; repeating it every tick
            // afterwards would be the doubled writer the gate exists to stop.
            const device: SeedDevice = {
                id: 'device-eq1',
                type: 'builtin-eq',
                parameterValues: { 'eq-low-gain': 0 },
                bypassed: true,
            };
            seedDeviceLane({ devices: [device], laneParameterId: 'device-eq1:eq-low-gain' });
            vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
            // The curve moves across the bypass. What the restatement owes the
            // plugin is where the lane is *now*, not the value it held when the
            // engine stopped stamping it — and the un-bypass replaced the track
            // snapshot, which drops the slew, so "now" is the curve value
            // itself rather than one tick of glide toward it.
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0.2).mockReturnValue(0.8);

            applyAutomation(0);

            expect(updateDeviceParam).not.toHaveBeenCalled();

            commitBypass(device.id, false);
            applyAutomation(1);

            expect(updateDeviceParam).toHaveBeenCalledTimes(1);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-eq1', 'eq-low-gain', 0.8);

            applyAutomation(2);

            expect(updateDeviceParam).toHaveBeenCalledTimes(1);
        });

        it('restates every lane on a carried device that comes back from bypass, not only the first', () => {
            // A plugin commonly carries several lanes. The release is one fact
            // about the device per tick, so consuming it where the first lane
            // reaches the device leaves every later lane reading a device that
            // was never bypassed — and its parameter stays where the bypass
            // left it, with no curve movement coming to correct it.
            const device: SeedDevice = {
                id: 'device-eq1',
                type: 'builtin-eq',
                parameterValues: { 'eq-low-gain': 0, 'eq-high-gain': 0 },
                bypassed: true,
            };
            seedTwoLanesOnOneDevice(device);
            vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);

            applyAutomation(0);

            expect(updateDeviceParam).not.toHaveBeenCalled();

            commitBypass(device.id, false);
            applyAutomation(1);

            expect(vi.mocked(updateDeviceParam).mock.calls.map((call) => call[2])).toEqual([
                'eq-low-gain',
                'eq-high-gain',
            ]);

            // And still exactly once each: the edge is spent for the tick after
            // it is resolved, not re-offered on every tick that follows.
            applyAutomation(2);

            expect(updateDeviceParam).toHaveBeenCalledTimes(2);
        });

        it('forgets a bypassed device’s state once the device leaves the snapshot', () => {
            // The ledger deliberately survives a replaced snapshot, because the
            // un-bypass *is* a replaced snapshot. What it must not survive is
            // the device leaving the project: an id that comes back belongs to
            // a device nobody bypassed — a plugin re-added, or another project
            // loaded onto the same ids — and a stale `true` would restate its
            // parameter over IPC on the first tick that reached it, doubling
            // the writer the carried gate exists to stop.
            const device: SeedDevice = {
                id: 'device-eq9',
                type: 'builtin-eq',
                parameterValues: { 'eq-low-gain': 0 },
                bypassed: true,
            };
            seedDeviceLane({ devices: [device], laneParameterId: 'device-eq9:eq-low-gain' });
            vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);

            applyAutomation(0);

            replaceDevices([]);
            applyAutomation(1);

            // Back under the same id, live, on a lane that is not moving:
            // nothing here is a release from bypass.
            replaceDevices([{ ...device, bypassed: false }]);
            applyAutomation(2);

            expect(updateDeviceParam).not.toHaveBeenCalled();
        });

        // A carried built-in is stamped from the engine's queue like a carried
        // plugin, but unlike a plugin its Web Audio node is the strip's own
        // fallback carrier — silent only while the session holds the gate
        // closed, and heard again the moment Stop reopens it. So the tick grid
        // still has one thing to do for it: keep that node on the curve,
        // without letting the value reach the engine.
        it('holds a carried built-in’s Web Audio fallback on a moving tick instead of writing the engine', () => {
            seedDeviceLane({
                devices: [{ id: 'device-k1', type: 'bacteria', parameterValues: { mix: 0 } }],
                laneParameterId: 'device-k1:mix',
            });
            vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);

            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).not.toHaveBeenCalled();
            // Two fallback holds: the scope-entry tick (#4741) at the curve's
            // own opening value, then the moving tick one glide later.
            expect(holdWebFallbackDeviceParam).toHaveBeenCalledTimes(2);
            expect(holdWebFallbackDeviceParam).toHaveBeenNthCalledWith(1, 'track-1', 'device-k1', 'mix', 0);
            expect(holdWebFallbackDeviceParam).toHaveBeenNthCalledWith(
                2,
                'track-1',
                'device-k1',
                'mix',
                slewStep(0, 0.75, AUTOMATION_SLEW_ALPHA)
            );
        });

        it('restates a carried built-in through the full door on release from bypass, not the fallback hold', () => {
            const device: SeedDevice = {
                id: 'device-k1',
                type: 'bacteria',
                parameterValues: { mix: 0 },
                bypassed: true,
            };
            seedDeviceLane({ devices: [device], laneParameterId: 'device-k1:mix' });
            vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0.2).mockReturnValue(0.8);

            applyAutomation(0);
            commitBypass(device.id, false);
            applyAutomation(1);

            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'device-k1', 'mix', 0.8);
            // The release went through the full door. The only fallback hold
            // is the pre-release scope-entry tick (#4741) at 0.2, on the node
            // the engine is not driving.
            expect(holdWebFallbackDeviceParam).toHaveBeenCalledTimes(1);
            expect(holdWebFallbackDeviceParam).toHaveBeenCalledWith('track-1', 'device-k1', 'mix', 0.2);
        });

        it('writes an uncarried built-in through the full door and holds nothing', () => {
            seedDeviceLane({
                devices: [{ id: 'device-k1', type: 'bacteria', parameterValues: { mix: 0 } }],
                laneParameterId: 'device-k1:mix',
            });

            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).toHaveBeenCalledWith(
                'track-1',
                'device-k1',
                'mix',
                slewStep(0, 0.75, AUTOMATION_SLEW_ALPHA)
            );
            expect(holdWebFallbackDeviceParam).not.toHaveBeenCalled();
        });

        // The Fermenter's fallback node answers to the instrument's snake_case
        // name, which is what `applyFermenterRuntimeParam` would have handed it
        // — the hold takes the same door and owes the same translation.
        it('holds a carried Fermenter’s fallback under the instrument’s own name', () => {
            // Its own device id: the per-parameter slew is module state keyed by
            // it, and a ride left behind by another spec would make this one's
            // first tick a movement it never made.
            seedDeviceLane({
                devices: [{ id: 'device-f2', type: 'fermenter', parameterValues: { filterCutoff: 0 } }],
                laneParameterId: 'device-f2:filterCutoff',
            });
            vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);

            // Hertz, both inside the declared cutoff range, so the first tick
            // rests where the curve already is and the value that lands on the
            // second is the slew's own rather than a clamp to the range floor.
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(5_000).mockReturnValue(10_000);
            applyAutomation(0);
            applyAutomation(1);

            expect(applyFermenterRuntimeParam).not.toHaveBeenCalled();
            // Two fallback holds: the scope-entry tick (#4741) resting at the
            // curve's own 5_000, then the moving tick one glide later.
            expect(holdWebFallbackDeviceParam).toHaveBeenCalledTimes(2);
            expect(holdWebFallbackDeviceParam).toHaveBeenNthCalledWith(1, 'track-1', 'device-f2', 'cutoff', 5_000);
            expect(holdWebFallbackDeviceParam).toHaveBeenNthCalledWith(
                2,
                'track-1',
                'device-f2',
                'cutoff',
                slewStep(5_000, 10_000, AUTOMATION_SLEW_ALPHA)
            );
        });

        it('restates a carried Fermenter through the runtime use case on release from bypass', () => {
            const device: SeedDevice = {
                id: 'device-f1',
                type: 'fermenter',
                parameterValues: { filterCutoff: 0 },
                bypassed: true,
            };
            seedDeviceLane({ devices: [device], laneParameterId: 'device-f1:filterCutoff' });
            vi.mocked(isDeviceCarriedByNativeSession).mockReturnValue(true);
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(1_000).mockReturnValue(5_000);

            applyAutomation(0);
            commitBypass(device.id, false);
            applyAutomation(1);

            // The un-bypass replaced the track snapshot, which drops the slew,
            // so the restatement owes the curve value itself.
            expect(applyFermenterRuntimeParam).toHaveBeenCalledWith(
                expect.objectContaining({ deviceId: 'device-f1', paramId: 'filterCutoff', value: 5_000 })
            );
            // The release went through the runtime use case. The only
            // fallback hold is the pre-release scope-entry tick (#4741) at
            // 1_000, on the node the engine is not driving.
            expect(holdWebFallbackDeviceParam).toHaveBeenCalledTimes(1);
            expect(holdWebFallbackDeviceParam).toHaveBeenCalledWith('track-1', 'device-f1', 'cutoff', 1_000);
        });
    });

    describe('lane.enabled gating', () => {
        function seedGatingTrack(devices: SeedDevice[]): void {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices,
                        gain: 0.5,
                        pan: 0,
                    },
                ],
            };
        }

        const GATE_EQ = { id: 'eq-gate', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } };

        it('does not drive a device param from a lane whose enabled flag is false', () => {
            seedGatingTrack([GATE_EQ]);
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-gate-disabled',
                        trackId: 'track-1',
                        parameterId: 'eq-gate:eq-low-gain',
                        enabled: false,
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);

            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).not.toHaveBeenCalled();
        });

        it('drives the same device param when the lane is enabled', () => {
            seedGatingTrack([GATE_EQ]);
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-gate-enabled',
                        trackId: 'track-1',
                        parameterId: 'eq-gate:eq-low-gain',
                        enabled: true,
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };
            // mockReset first: the disabled case above queues a mockReturnValueOnce
            // it never consumes (its lane is gated out before the lookup), and
            // clearAllMocks does not drain a once-queue — the leftover would make
            // both ticks read the same value and suppress the dispatch here.
            vi.mocked(getAutomationValueAtBeat).mockReset();
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);

            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'eq-gate', 'eq-low-gain', expect.any(Number));
        });

        it('does not schedule fader gain, nor claim the track, for a disabled gain lane', () => {
            seedGatingTrack([]);
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-gate-gain',
                        trackId: 'track-1',
                        parameterId: 'gain',
                        enabled: false,
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };

            const owned = applyAutomation(0);

            expect(scheduleTrackGain).not.toHaveBeenCalled();
            expect(owned.has('track-1')).toBe(false);
        });
    });

    describe('restores the manual base when a lane stops driving', () => {
        type GateTrack = { automationMode: string };

        function seedRestorableDeviceLane(laneId: string): void {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [{ id: 'eq-restore', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0.2 } }],
                        gain: 0.4,
                        pan: 12,
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: laneId,
                        trackId: 'track-1',
                        parameterId: 'eq-restore:eq-low-gain',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReset();
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0).mockReturnValue(0.75);
        }

        function setAutomationMode(mode: string): void {
            mutableTrackStore.value = {
                ...mutableTrackStore.value,
                tracks: (mutableTrackStore.value.tracks as GateTrack[]).map((track) => ({
                    ...track,
                    automationMode: mode,
                })),
            };
        }

        it('writes the device parameter back to its persisted value when the mode goes off', () => {
            seedRestorableDeviceLane('lane-restore-off');
            applyAutomation(0);
            applyAutomation(1);
            // The scope-entry tick (#4741) and the moving tick.
            expect(updateDeviceParam).toHaveBeenCalledTimes(2);

            setAutomationMode('off');
            applyAutomation(2);

            // 0.2 is the device's own persisted parameterValues entry — the manual
            // value 'off' is supposed to play. Before this, the parameter simply
            // froze wherever the ride left it (~0.3 from the slew above).
            expect(updateDeviceParam).toHaveBeenLastCalledWith('track-1', 'eq-restore', 'eq-low-gain', 0.2);
        });

        it('restores once, not on every subsequent tick', () => {
            seedRestorableDeviceLane('lane-restore-once');
            applyAutomation(0);
            applyAutomation(1);

            setAutomationMode('off');
            applyAutomation(2);
            const afterRestore = vi.mocked(updateDeviceParam).mock.calls.length;
            applyAutomation(3);
            applyAutomation(4);

            expect(vi.mocked(updateDeviceParam).mock.calls.length).toBe(afterRestore);
        });

        it('restores the fader to the track gain, and releases the track to the VCA writer', () => {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [],
                        gain: 0.4,
                        pan: 12,
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-restore-gain',
                        trackId: 'track-1',
                        parameterId: 'gain',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReset();
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.75);
            applyAutomation(0);

            setAutomationMode('off');
            const owned = applyAutomation(1);

            expect(scheduleTrackGain).toHaveBeenLastCalledWith('track-1', 0.4, 5);
            expect(owned.has('track-1')).toBe(false);
        });

        it('restores when the lane itself is disabled mid-ride and does not strand the parameter', () => {
            seedRestorableDeviceLane('lane-restore-disabled');
            applyAutomation(0);
            applyAutomation(1);

            (mutableAutomationStore.value.lanes as Array<{ enabled?: boolean }>)[0]!.enabled = false;
            applyAutomation(2);

            expect(updateDeviceParam).toHaveBeenLastCalledWith('track-1', 'eq-restore', 'eq-low-gain', 0.2);
        });

        it('restores a persisted send base when undo removes its driving lane', () => {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [],
                        sends: [{ busId: 'bus-hall', level: 0.5, preFader: true }],
                        gain: 0.4,
                        pan: 12,
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-removed-send-restore',
                        trackId: 'track-1',
                        parameterId: 'send:bus-hall',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.25 }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReset();
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.25);
            vi.mocked(getCompensationDelay).mockReturnValue(0.05);
            applyAutomation(16);
            expect(scheduleSendAutomation).toHaveBeenLastCalledWith('track-1', 'bus-hall', 0.25, 5.05);

            mutableAutomationStore.value = { lanes: [] };
            applyAutomation(16);

            expect(scheduleSendAutomation).toHaveBeenLastCalledWith('track-1', 'bus-hall', 0.5, 5.05);
        });
    });

    describe('AutoMatch release ramp', () => {
        it('writes the AutoMatch blend instead of the raw curve value while a release is gliding', () => {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'touch',
                        clips: [],
                        midiFx: [],
                        devices: [{ id: 'eq-am', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                        gain: 0.4,
                        pan: 0,
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-automatch',
                        trackId: 'track-1',
                        parameterId: 'eq-am:eq-low-gain',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReset();
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.75);

            // Drive the lane normally first, so its slew holds a real pre-ride
            // value (~0.3) — the stale value a release must NOT glide from.
            vi.mocked(resolveAutoMatchValue).mockImplementation(({ automationValue }) => ({
                value: automationValue,
                isReleaseStart: false,
            }));
            vi.mocked(getAutomationValueAtBeat).mockReturnValueOnce(0);
            applyAutomation(0);
            applyAutomation(1);

            // Now release at 0.2 and glide back toward the curve's 0.75.
            vi.mocked(resolveAutoMatchValue).mockReturnValueOnce({ value: 0.2, isReleaseStart: true });
            applyAutomation(2);
            vi.mocked(resolveAutoMatchValue).mockReturnValueOnce({ value: 0.3375, isReleaseStart: false });
            applyAutomation(3);

            // The release tick re-seeds the slew at 0.2, so the next write is one
            // slew step from 0.2 toward the blend. Without the re-seed the slew
            // would still hold the stale pre-ride value and land elsewhere;
            // without the blend it would chase the curve's 0.75 outright.
            expect(updateDeviceParam).toHaveBeenLastCalledWith(
                'track-1',
                'eq-am',
                'eq-low-gain',
                slewStep(0.2, 0.3375, AUTOMATION_SLEW_ALPHA)
            );
        });

        it('passes the curve value and the engine clock to the AutoMatch resolver', () => {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'touch',
                        clips: [],
                        midiFx: [],
                        devices: [{ id: 'eq-am2', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                        gain: 0.4,
                        pan: 0,
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-automatch-args',
                        trackId: 'track-1',
                        parameterId: 'eq-am2:eq-low-gain',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.75 }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReset();
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.75);

            applyAutomation(0);

            expect(resolveAutoMatchValue).toHaveBeenCalledWith({
                trackId: 'track-1',
                parameterId: 'eq-am2:eq-low-gain',
                automationValue: 0.75,
                nowSeconds: 5,
            });
        });
    });

    describe("the parameter descriptor's declared contract", () => {
        // `dutch-oven` is used because it declares both halves of the contract
        // against real product data: `shimmer_pitch` is automatable: false, and
        // `mix` declares minValue 0 / maxValue 1.
        function seedDescriptorLane(options: {
            laneId: string;
            deviceId: string;
            paramId: string;
            curveValue: number;
            /**
             * The value the first tick reads. The per-param slew only dispatches
             * once the smoothed value has moved past SLEW_EPSILON, so the lane
             * has to be seeded at something other than where it lands.
             */
            primeValue?: number;
        }): void {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices: [
                            {
                                id: options.deviceId,
                                type: 'dutch-oven',
                                parameterValues: { [options.paramId]: 0.2 },
                            },
                        ],
                        gain: 0.5,
                        pan: 0,
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: options.laneId,
                        trackId: 'track-1',
                        parameterId: `${options.deviceId}:${options.paramId}`,
                        minValue: 0,
                        points: [{ beat: 0, value: options.curveValue }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReset();
            vi.mocked(getAutomationValueAtBeat)
                .mockReturnValueOnce(options.primeValue ?? 0)
                .mockReturnValue(options.curveValue);
        }

        it('refuses to drive a parameter the descriptor marks non-automatable', () => {
            seedDescriptorLane({
                laneId: 'lane-non-automatable',
                deviceId: 'ov-shimmer',
                paramId: 'shimmer_pitch',
                curveValue: 0.75,
            });

            applyAutomation(0);
            applyAutomation(1);

            // Key presence alone used to be the whole test, and the key is
            // present here — a stored lane, a preset or a project file puts it
            // there whether or not the picker would ever have offered it.
            expect(updateDeviceParam).not.toHaveBeenCalled();
        });

        it('drives an automatable parameter on the same device', () => {
            seedDescriptorLane({
                laneId: 'lane-automatable',
                deviceId: 'ov-mix',
                paramId: 'mix',
                curveValue: 0.75,
            });

            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'ov-mix', 'mix', expect.any(Number));
        });

        it('holds an out-of-range curve value to the declared maximum before it reaches the engine', () => {
            // Lane data is validated on load for finiteness and
            // `maxValue >= minValue` only, never against the descriptor, so a
            // stored curve can ask for 4.2 on a 0..1 control.
            seedDescriptorLane({
                laneId: 'lane-overshoot',
                deviceId: 'ov-clamp-high',
                paramId: 'mix',
                curveValue: 4.2,
            });

            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).toHaveBeenLastCalledWith('track-1', 'ov-clamp-high', 'mix', 1);
        });

        it('holds an under-range curve value to the declared minimum', () => {
            seedDescriptorLane({
                laneId: 'lane-undershoot',
                deviceId: 'ov-clamp-low',
                paramId: 'mix',
                curveValue: -3,
                primeValue: 1,
            });

            applyAutomation(0);
            applyAutomation(1);

            expect(updateDeviceParam).toHaveBeenLastCalledWith('track-1', 'ov-clamp-low', 'mix', 0);
        });
    });

    describe('duplicate track-level lanes on one parameter (#4928)', () => {
        /**
         * Two track-level lanes reach one parameter only through a CRDT collab
         * merge or legacy/preset data — the add-lane action folds track-level
         * duplicates. Every export family resolves such duplicates through the
         * automation merges, where the later single-point lane compiles to a
         * lone zero-length terminator covering no span and contributes nothing
         * (pinned as the agreement target by
         * offlineScheduler `trackLaneSinglePointDuplicateParity.spec.ts`). The
         * live apply resolves the same duplicates the same way: the no-span
         * lane stands down in favour of the sibling whose curve has material.
         */
        type DuplicateLaneSeed = {
            id: string;
            parameterId: string;
            points: Array<{ beat: number; value: number }>;
            enabled?: boolean;
        };

        function seedDuplicateTrackLanes(devices: SeedDevice[], lanes: DuplicateLaneSeed[]): void {
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'track-1',
                        kind: 'audio',
                        automationMode: 'read',
                        clips: [],
                        midiFx: [],
                        devices,
                        gain: 0.4,
                        pan: 0,
                        sends: [],
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: lanes.map((lane) => ({ ...lane, trackId: 'track-1', minValue: 0 })),
            };
        }

        function voiceLaneCurves(byLaneId: Record<string, (beat: number) => number>): void {
            vi.mocked(getAutomationValueAtBeat).mockImplementation(
                (laneId: string, beat: number) => byLaneId[laneId]?.(beat) ?? 0
            );
        }

        const RAMP_POINTS = [
            { beat: 0, value: 0.2 },
            { beat: 16, value: 0.6 },
        ];
        const HELD_POINTS = [{ beat: 4, value: 0.9 }];

        it('keeps a suppressed fader lane from restoring over the material fader when a device has gain', () => {
            const devices = [{ id: 'crust-id', type: 'crust', parameterValues: { gain: 0 } }];
            const lanes = [
                { id: 'lane-ramp', parameterId: 'gain', points: RAMP_POINTS },
                {
                    id: 'lane-held',
                    parameterId: 'gain',
                    points: [
                        { beat: 0, value: 0.9 },
                        { beat: 16, value: 0.9 },
                    ],
                },
                { id: 'device', parameterId: 'crust-id:gain', points: RAMP_POINTS },
            ];
            seedDuplicateTrackLanes(devices, lanes);
            voiceLaneCurves({ 'lane-ramp': () => 0.2, 'lane-held': () => 0.9, device: () => 0.3 });
            applyAutomation(0);
            vi.mocked(scheduleTrackGain).mockClear();
            seedDuplicateTrackLanes(devices, [lanes[0]!, { ...lanes[1]!, points: HELD_POINTS }, lanes[2]!]);
            applyAutomation(1);
            expect(vi.mocked(scheduleTrackGain).mock.calls.map((call) => call[1])).toEqual([0.2]);
            expect(updateDeviceParam).toHaveBeenCalledWith('track-1', 'crust-id', 'gain', expect.any(Number));
        });

        it('gain: voices the earlier material lane and never the later single-point lane', () => {
            seedDuplicateTrackLanes(
                [],
                [
                    { id: 'lane-ramp', parameterId: 'gain', points: RAMP_POINTS },
                    { id: 'lane-held', parameterId: 'gain', points: HELD_POINTS },
                ]
            );
            voiceLaneCurves({
                'lane-ramp': (beat) => (beat < 8 ? 0.2 : 0.6),
                'lane-held': () => 0.9,
            });

            applyAutomation(0);
            applyAutomation(8);

            expect(vi.mocked(scheduleTrackGain).mock.calls.map((call) => call[1])).toEqual([0.2, 0.6]);
        });

        it('device param: delivers the earlier material lane and never the later single-point lane', () => {
            seedDuplicateTrackLanes(
                [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                [
                    { id: 'lane-ramp', parameterId: 'device-eq1:eq-low-gain', points: RAMP_POINTS },
                    { id: 'lane-held', parameterId: 'device-eq1:eq-low-gain', points: HELD_POINTS },
                ]
            );
            voiceLaneCurves({
                'lane-ramp': (beat) => (beat < 8 ? 0.2 : 0.6),
                'lane-held': () => 0.9,
            });

            // The scope-entry snap (#4741) on the first tick and the epoch
            // bump on the second deliver exact curve values instead of slew
            // glides, so the delivered sequence is assertable as written.
            schedulerSession.discontinuityEpoch = 900;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 901;
            applyAutomation(8);

            expect(vi.mocked(updateDeviceParam).mock.calls.map((call) => call[3])).toEqual([0.2, 0.6]);
        });

        it('device param: a legacy-spelled single-point duplicate stands down beside a canonical material sibling', () => {
            // Both spellings resolve to one device target — the canonical
            // `device-id:param` and the legacy `device-type:param` — so the
            // export merges both streams into one (device, parameter) group
            // where the lone terminator contributes nothing. Live must group
            // by that resolved target too: keyed by the raw string, the held
            // duplicate would see no material sibling and drive flat 0.9 over
            // the sibling's ramp.
            seedDuplicateTrackLanes(
                [{ id: 'device-eq1', type: 'builtin-eq', parameterValues: { 'eq-low-gain': 0 } }],
                [
                    { id: 'lane-ramp', parameterId: 'device-eq1:eq-low-gain', points: RAMP_POINTS },
                    { id: 'lane-held', parameterId: 'builtin-eq:eq-low-gain', points: HELD_POINTS },
                ]
            );
            voiceLaneCurves({
                'lane-ramp': (beat) => (beat < 8 ? 0.2 : 0.6),
                'lane-held': () => 0.9,
            });

            schedulerSession.discontinuityEpoch = 900;
            applyAutomation(0);
            schedulerSession.discontinuityEpoch = 901;
            applyAutomation(8);

            expect(vi.mocked(updateDeviceParam).mock.calls.map((call) => call[3])).toEqual([0.2, 0.6]);
        });

        it('lets the single-point lane drive again once the material lane is gone', () => {
            seedDuplicateTrackLanes(
                [],
                [
                    { id: 'lane-ramp', parameterId: 'gain', points: RAMP_POINTS },
                    { id: 'lane-held', parameterId: 'gain', points: HELD_POINTS },
                ]
            );
            voiceLaneCurves({
                'lane-ramp': () => 0.2,
                'lane-held': () => 0.9,
            });
            applyAutomation(0);

            mutableAutomationStore.value = {
                lanes: [{ id: 'lane-held', trackId: 'track-1', parameterId: 'gain', minValue: 0, points: HELD_POINTS }],
            };
            applyAutomation(1);

            expect(scheduleTrackGain).toHaveBeenLastCalledWith('track-1', 0.9, 5);
        });

        it('still plays the single-point lane when the material sibling is disabled', () => {
            // A disabled lane is not in the export's stream collection either
            // (`scheduleTrackAutomation` filters `enabled !== false`), so the
            // held lane's lone terminator is the only stream and its value is
            // what an export holds — live must play it.
            seedDuplicateTrackLanes(
                [],
                [
                    { id: 'lane-ramp', parameterId: 'gain', points: RAMP_POINTS, enabled: false },
                    { id: 'lane-held', parameterId: 'gain', points: HELD_POINTS },
                ]
            );
            voiceLaneCurves({
                'lane-ramp': () => 0.2,
                'lane-held': () => 0.9,
            });

            applyAutomation(0);

            expect(scheduleTrackGain).toHaveBeenLastCalledWith('track-1', 0.9, 5);
        });

        it('keeps later-lane-wins when both duplicates are single-point', () => {
            // No sibling carries material, so there is nothing to stand down
            // for: the merge splices equal zero-span streams to the last one's
            // value, and live keeps its last-write-wins per tick.
            seedDuplicateTrackLanes(
                [],
                [
                    { id: 'lane-first', parameterId: 'gain', points: [{ beat: 0, value: 0.3 }] },
                    { id: 'lane-second', parameterId: 'gain', points: [{ beat: 4, value: 0.7 }] },
                ]
            );
            voiceLaneCurves({
                'lane-first': () => 0.3,
                'lane-second': () => 0.7,
            });

            applyAutomation(0);

            expect(scheduleTrackGain).toHaveBeenLastCalledWith('track-1', 0.7, 5);
        });
    });

    describe('canonical VCA track gain automation and per-member PDC restore', () => {
        it('drives and restores member vcaGainNode using each member track PDC delay', () => {
            vi.mocked(getCompensationDelay).mockImplementation((trackId) => {
                if (trackId === 'member-a') {
                    return 0.25;
                }
                if (trackId === 'member-b') {
                    return 0.5;
                }
                return 0;
            });
            mutableTrackStore.value = {
                tracks: [
                    {
                        id: 'vca-1',
                        kind: 'vca',
                        gain: 0.4,
                        pan: 0,
                        disabled: false,
                        automationMode: 'read',
                        devices: [],
                        clips: [],
                        sends: [],
                    },
                    {
                        id: 'member-a',
                        kind: 'audio',
                        gain: 0.8,
                        pan: 0,
                        vcaGroupId: 'vca-1',
                        automationMode: 'read',
                        devices: [],
                        clips: [],
                        sends: [],
                    },
                    {
                        id: 'member-b',
                        kind: 'audio',
                        gain: 0.7,
                        pan: 0,
                        vcaGroupId: 'vca-1',
                        automationMode: 'read',
                        devices: [],
                        clips: [],
                        sends: [],
                    },
                ],
            };
            mutableAutomationStore.value = {
                lanes: [
                    {
                        id: 'lane-vca',
                        trackId: 'vca-1',
                        parameterId: 'gain',
                        minValue: 0,
                        points: [{ beat: 0, value: 0.9 }],
                    },
                ],
            };
            vi.mocked(getAutomationValueAtBeat).mockReturnValue(0.9);

            const driven = applyAutomation(0);
            expect(driven.has('vca-1')).toBe(true);
            expect(scheduleTrackGain).not.toHaveBeenCalled();
            expect(scheduleTrackVcaMultiplier).toHaveBeenCalledWith('member-a', 0.9, 5.25);
            expect(scheduleTrackVcaMultiplier).toHaveBeenCalledWith('member-b', 0.9, 5.5);

            vi.mocked(scheduleTrackVcaMultiplier).mockClear();
            // Switch VCA track automationMode to 'off' -> restore static VCA gain (0.4) per member PDC
            // AND keep vca-1 in the returned set so applyVcaGains does not overwrite it at `now`!
            mutableTrackStore.value = {
                tracks: (mutableTrackStore.value.tracks as Array<{ id: string; automationMode: string }>).map((t) =>
                    t.id === 'vca-1' ? { ...t, automationMode: 'off' } : t
                ),
            };
            const restoredOff = applyAutomation(1);
            expect(restoredOff.has('vca-1')).toBe(true);
            vi.mocked(setTrackVcaMultiplier).mockClear();
            applyVcaGains(restoredOff);
            expect(setTrackVcaMultiplier).not.toHaveBeenCalled();
            expect(scheduleTrackVcaMultiplier).toHaveBeenCalledWith('member-a', 0.4, 5.25);
            expect(scheduleTrackVcaMultiplier).toHaveBeenCalledWith('member-b', 0.4, 5.5);

            // Re-engage, then remove the VCA gain lane -> restore static VCA gain per member PDC
            // AND keep vca-1 in the returned set on the removal tick too!
            mutableTrackStore.value = {
                tracks: (mutableTrackStore.value.tracks as Array<{ id: string; automationMode: string }>).map((t) =>
                    t.id === 'vca-1' ? { ...t, automationMode: 'read' } : t
                ),
            };
            applyAutomation(2);
            vi.mocked(scheduleTrackVcaMultiplier).mockClear();
            vi.mocked(setTrackVcaMultiplier).mockClear();
            mutableAutomationStore.value = { lanes: [] };
            const restoredRemoved = applyAutomation(3);
            expect(restoredRemoved.has('vca-1')).toBe(true);
            applyVcaGains(restoredRemoved);
            expect(setTrackVcaMultiplier).not.toHaveBeenCalled();
            expect(scheduleTrackVcaMultiplier).toHaveBeenCalledWith('member-a', 0.4, 5.25);
            expect(scheduleTrackVcaMultiplier).toHaveBeenCalledWith('member-b', 0.4, 5.5);
        });
    });
});
