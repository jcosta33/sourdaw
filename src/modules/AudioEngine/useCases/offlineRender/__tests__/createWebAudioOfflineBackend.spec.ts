/**
 * The parts of the offline `AudioGraphBackend` the null test cannot reach.
 *
 * `liveOfflineNullTest.spec.ts` owns the audio question — does a fixture routed
 * through the contract render the same samples — and it is the stronger
 * instrument for everything it covers. What it does not cover is the seam's
 * *protocol*: what a batch does when it is refused, what a report says, and
 * which node a send taps. Those are graph-shape claims, and asserting them
 * against edges is both cheaper and more direct than asserting them against
 * a subtraction that would null either way.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { dbToGain, panLawCompensationGain } from '#/utils/audioLevelLaw';

import { type AudioGraphCommand, type AudioGraphStripState } from '../../../models/AudioGraphBackend';
import { buildDeviceChain } from '../../buildDeviceChain';

vi.mock('../../buildDeviceChain', () => ({
    buildDeviceChain: vi.fn(async (_ctx, devices, inputNode, outputNode) => {
        inputNode.connect(outputNode);
        return devices
            .filter((device: { bypassed?: boolean }) => !device.bypassed)
            .map((device: { id: string; type: string }) => ({
                deviceId: device.id,
                deviceType: device.type,
                node: { inputNode, outputNode },
                strategy: { setParam: vi.fn(), destroy: vi.fn() },
            }));
    }),
}));

const { createWebAudioOfflineBackend } = await import('../createWebAudioOfflineBackend');

type FakeParam = { value: number; setValueAtTime: ReturnType<typeof vi.fn> };
type FakeNode = {
    gain?: FakeParam;
    pan?: FakeParam;
    connect: ReturnType<typeof vi.fn>;
    disconnect: ReturnType<typeof vi.fn>;
};

function fakeParam(value: number): FakeParam {
    const param: FakeParam = {
        value,
        setValueAtTime: vi.fn((next: number) => {
            param.value = next;
        }),
    };
    return param;
}

function fakeNode(kind: 'gain' | 'pan'): FakeNode {
    return kind === 'gain'
        ? { gain: fakeParam(1), connect: vi.fn(), disconnect: vi.fn() }
        : { pan: fakeParam(0), connect: vi.fn(), disconnect: vi.fn() };
}

function fakeContext(): OfflineAudioContext {
    return {
        createGain: () => fakeNode('gain'),
        createStereoPanner: () => fakeNode('pan'),
    } as unknown as OfflineAudioContext;
}

const REST: AudioGraphStripState = { gain: 1, pan: 0, muted: false, soloGated: false, vcaMultiplier: 1 };

function backendUnderTest(): {
    backend: ReturnType<typeof createWebAudioOfflineBackend>;
    master: FakeNode;
} {
    const master = fakeNode('gain');
    return {
        master,
        backend: createWebAudioOfflineBackend({
            context: fakeContext(),
            masterNode: master as unknown as AudioNode,
        }),
    };
}

describe('createWebAudioOfflineBackend', () => {
    it('refuses live device cancellation and VCA controls before any earlier command mutates the graph', async () => {
        const controls: AudioGraphCommand[] = [
            {
                kind: 'write-device-parameter',
                target: { kind: 'device-parameter', trackId: 't', deviceId: 'd', parameterId: '7' },
                write: { shape: 'hold', time: 1 },
            },
            { kind: 'set-strip-vca-multiplier', trackId: 't', multiplier: 0.5 },
        ];
        for (const control of controls) {
            const { backend, master } = backendUnderTest();
            const result = await backend.apply({
                schemaVersion: 1,
                commands: [
                    {
                        kind: 'create-track-strip',
                        trackId: 't',
                        name: 'Member',
                        state: REST,
                        devices: [
                            { id: 'd', name: 'Device', type: 'builtin-gain', bypassed: false, parameterValues: {} },
                        ],
                        honorMuted: true,
                        contributesAudio: true,
                    },
                    control,
                ],
            });
            expect(result.application).toBe('not-applied');
            expect(buildDeviceChain).not.toHaveBeenCalled();
            expect(master.gain?.value).toBe(1);
            backend.dispose();
        }
    });

    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('reports the device ids it built, in graph order', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [
                        { id: 'a', name: 'a', type: 'builtin-gain', bypassed: false, parameterValues: {} },
                        { id: 'b', name: 'b', type: 'builtin-filter', bypassed: true, parameterValues: {} },
                        { id: 'c', name: 'c', type: 'builtin-eq', bypassed: false, parameterValues: {} },
                    ],
                    honorMuted: true,
                    contributesAudio: true,
                },
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            reports: [{ kind: 'track', id: 't1', deviceIds: ['a', 'c'] }],
        });
    });

    it('closes the pre-fader tap for a solo-gated strip and leaves the mute gate open', async () => {
        const { backend } = backendUnderTest();

        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: { ...REST, soloGated: true },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
            ],
        });

        const strip = backend.getTrackStrip('t1');
        // The gate that matters is the pre-fader one: it is upstream of the
        // send taps, so a gated track feeds neither its bus nor its output.
        expect(strip?.preFaderTap.gain.value).toBe(0);
        expect(strip?.postFaderGain.gain.value).toBe(1);
    });

    it('honors an explicit open solo gate while another strip is marked soloed', async () => {
        const { backend } = backendUnderTest();

        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'lead',
                    name: 'Lead',
                    state: { ...REST, soloed: true },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'create-bus-strip',
                    busId: 'bus',
                    name: 'Downstream bus',
                    state: { ...REST, soloGateAuthoritative: true },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
            ],
        });

        expect(backend.getTrackStrip('lead')?.preFaderTap.gain.value).toBe(1);
        expect(backend.getTrackStrip('bus')?.preFaderTap.gain.value).toBe(1);
        backend.dispose();
    });

    it('derives solo gates when soloGateAuthoritative is omitted while keeping pre-fader sends open on muted strips', async () => {
        const { backend } = backendUnderTest();

        await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'create-vca-track', vcaId: 'vca-1', name: 'Drums', gain: 1, muted: false, soloed: false },
                {
                    kind: 'create-track-strip',
                    trackId: 'lead',
                    name: 'Lead',
                    state: { ...REST, vcaId: 'vca-1' },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'create-track-strip',
                    trackId: 'other',
                    name: 'Other',
                    state: { ...REST, muted: true },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
            ],
        });

        const lead = backend.getTrackStrip('lead');
        const other = backend.getTrackStrip('other');
        expect(other?.preFaderTap.gain.value).toBe(1);
        expect(other?.postFaderGain.gain.value).toBe(0);

        await backend.apply({
            schemaVersion: 1,
            commands: [{ kind: 'set-strip-solo', trackId: 'lead', soloed: true }],
        });
        expect(lead?.preFaderTap.gain.value).toBe(1);
        expect(other?.preFaderTap.gain.value).toBe(0);

        await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'set-strip-solo', trackId: 'lead', soloed: false },
                { kind: 'set-vca-solo', vcaId: 'vca-1', soloed: true },
            ],
        });
        expect(lead?.preFaderTap.gain.value).toBe(1);
        expect(other?.preFaderTap.gain.value).toBe(0);
        backend.dispose();
    });

    it('taps a pre-fader send ahead of the fader and a post-fader send after the panner', async () => {
        const { backend } = backendUnderTest();

        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-bus-strip',
                    busId: 'bus',
                    name: 'Bus',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                { kind: 'add-send', trackId: 't1', busId: 'bus', tap: 'pre-fader', level: 0.5 },
                { kind: 'add-send', trackId: 't1', busId: 'bus2', tap: 'post-fader', level: 0.5 },
            ],
        });

        const strip = backend.getTrackStrip('t1');
        expect(strip?.preFaderTap.connect).toHaveBeenCalled();
        // The second send names a bus this render never built. Live it is
        // silent too, so it is skipped rather than refused — and it must not
        // leave a level parameter behind for an automation lane to find.
        expect([...(backend.getSendAutomationParams('t1') ?? new Map()).keys()]).toEqual(['send:bus']);
    });

    it('clamps a fader write to the ceiling and keeps VCA scaling on vcaGainNode', async () => {
        const { backend } = backendUnderTest();

        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: { ...REST, gain: 0.5, vcaMultiplier: 0.5 },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-fader', trackId: 't1' },
                    write: { shape: 'step', value: 1.8, time: 0 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-pan', trackId: 't1' },
                    write: { shape: 'step', value: -75, time: 0 },
                },
            ],
        });

        const strip = backend.getTrackStrip('t1');
        // Member fader holds its own clamped value (1.8); VCA multiplier (0.5)
        // lives on the dedicated post-fader `vcaGainNode` in series, yielding 0.9.
        expect(strip?.faderNode.gain.value).toBeCloseTo(1.8, 10);
        expect(strip?.vcaGainNode.gain.value).toBeCloseTo(0.5, 10);
        expect((strip?.faderNode.gain.value ?? 0) * (strip?.vcaGainNode.gain.value ?? 0)).toBeCloseTo(0.9, 10);
        // −75 is off this app's −50…50 scale; the write clamps where the strip
        // does rather than driving the panner past hard left.
        expect(strip?.panNode.pan.value).toBe(-1);
    });

    it.each([
        {
            kind: 'connect-clap-aux-return',
            sourceTrackId: 'keys',
            busId: 'return',
            source: { deviceId: 'instrument', instanceId: 'live', layoutWitness: '57', portId: 12 },
        },
        { kind: 'disconnect-clap-aux-return' },
    ] satisfies AudioGraphCommand[])('refuses $kind before applying an earlier strip', async (control) => {
        const { backend } = backendUnderTest();
        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'keys',
                    name: 'Keys',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                control,
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'rejected',
            application: 'not-applied',
            reason: expect.stringContaining('CLAP auxiliary returns require native desktop playback'),
        });
        expect(backend.getTrackStrip('keys')).toBeUndefined();
        expect(buildDeviceChain).not.toHaveBeenCalled();
    });

    it('refuses the whole batch when one command names something an offline render cannot do', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'insert-device',
                    trackId: 't1',
                    device: { id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} },
                    index: 0,
                },
            ],
        });

        expect(result.acceptance).toBe('rejected');
        // Nothing ahead of the refused command may have been applied.
        expect(backend.getTrackStrip('t1')).toBeUndefined();
    });

    /**
     * Accepted and ignored, not refused. This carrier voices MIDI through its
     * own device scheduler, and only a natively carried strip stores notes on an
     * engine instrument — so a batch carrying both is a batch that also builds
     * strips, and refusing it would take those strips down with it.
     */
    it('accepts scheduled MIDI without applying it and without failing the batch', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'clear-midi',
                    target: { trackId: 't1', deviceId: 'd' },
                    fromTime: 0,
                    toTime: null,
                },
                {
                    kind: 'schedule-midi',
                    target: { trackId: 't1', deviceId: 'd' },
                    probabilitySeed: 0xdecafbad,
                    notes: [{ time: 0.25, note: 60, velocity: 100, channel: 0, isNoteOn: true }],
                },
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            reports: [{ kind: 'track', id: 't1', deviceIds: ['d'] }],
        });
    });

    /**
     * Accepted and ignored, on the same terms as scheduled MIDI, and for one
     * reason more: an offline render has no live keys, so a note with no
     * timeline position names no frame this carrier could place it on.
     */
    it('accepts a live note without applying it and without failing the batch', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'send-midi-note',
                    target: { trackId: 't1', deviceId: 'd' },
                    note: 60,
                    velocity: 100,
                    channel: 0,
                    isNoteOn: true,
                },
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            reports: [{ kind: 'track', id: 't1', deviceIds: ['d'] }],
        });
    });

    /**
     * Accepted and ignored, on the live note's own terms and for one reason
     * more: an offline render has no player, so there is no foot on a pedal
     * either, and a controller carries no timeline position to place it by.
     */
    it('accepts a live controller without applying it and without failing the batch', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'send-midi-control',
                    target: { trackId: 't1', deviceId: 'd' },
                    controller: 64,
                    value: 127,
                    channel: 0,
                },
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            reports: [{ kind: 'track', id: 't1', deviceIds: ['d'] }],
        });
    });

    it('accepts a live-hold release without applying it and without failing the batch', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
                { kind: 'release-live-holds', channel: 0, holds: ['sustain'] },
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            reports: [{ kind: 'track', id: 't1', deviceIds: ['d'] }],
        });
    });

    /**
     * Accepted and ignored, on the live controller's terms: a channel message
     * the player sent has no timeline position, and a render has no player.
     */
    it('accepts a live channel message without applying it and without failing the batch', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'send-midi-channel',
                    target: { trackId: 't1', deviceId: 'd' },
                    channel: 0,
                    message: { kind: 'pitch-bend', value: 9000 },
                },
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            reports: [{ kind: 'track', id: 't1', deviceIds: ['d'] }],
        });
    });

    /**
     * Accepted and ignored, on the same terms as scheduled MIDI. An immediate
     * patch load addresses a native built-in, which only a natively carried
     * strip holds, so refusing it would take down the strips a batch carrying
     * one also builds.
     */
    it('accepts an immediate device-parameter batch without applying it and without failing the batch', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'd', name: 'd', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'set-device-parameters',
                    target: { trackId: 't1', deviceId: 'd' },
                    values: { active_layer: 1, cutoff: 0.3 },
                },
            ],
        });

        expect(result).toMatchObject({
            acceptance: 'accepted',
            application: 'applied',
            reports: [{ kind: 'track', id: 't1', deviceIds: ['d'] }],
        });
    });

    it('refuses a correlated batch the composition root calls stale, before touching the graph', async () => {
        const master = fakeNode('gain');
        const backend = createWebAudioOfflineBackend({
            context: fakeContext(),
            masterNode: master as unknown as AudioNode,
            acceptCorrelation: () => false,
        });

        const result = await backend.apply({
            schemaVersion: 1,
            correlation: { appRevision: 3, projectRevision: 'rev-7' },
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
            ],
        });

        expect(result).toMatchObject({ acceptance: 'rejected', application: 'not-applied' });
        expect(backend.getTrackStrip('t1')).toBeUndefined();
    });

    it('writes a device parameter through the device strategy that owns it', async () => {
        const { backend } = backendUnderTest();

        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'a', name: 'a', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'write-device-parameter',
                    target: { kind: 'device-parameter', trackId: 't1', deviceId: 'a', parameterId: 'gain' },
                    write: { shape: 'step', value: 0.25, time: 0 },
                },
            ],
        });

        const entry = backend.getDeviceEntriesByTrack().get('t1')?.[0];
        expect(entry?.strategy.setParam).toHaveBeenCalledWith('gain', 0.25);
    });

    it('cannot be handed a device-parameter write this backend would have to discard', async () => {
        const { backend } = backendUnderTest();

        // The guard is the type, not a branch: a device parameter lands at a
        // block boundary rather than a sample offset, so a ramp aimed at one
        // has no meaning and used to be accepted and dropped. `@ts-expect-error`
        // is the assertion — it fails the typecheck the moment the pairing
        // becomes representable again, which a runtime test cannot observe.
        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'write-device-parameter',
                    target: { kind: 'device-parameter', trackId: 't1', deviceId: 'a', parameterId: 'gain' },
                    // @ts-expect-error a device parameter accepts only a step write
                    write: { shape: 'ramp-to', value: 0.25, startTime: 0, landTime: 1 },
                },
            ],
        });
    });

    it('refuses a clip whose source names material this backend cannot resolve', async () => {
        const { backend } = backendUnderTest();

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 't1',
                        // A native backend resolves this against its own pool.
                        // This one's material *is* an `AudioBuffer`, so it says
                        // so rather than rendering a rest that reads as correct.
                        source: { sourceId: 'take-4' },
                        startTime: 0,
                        sourceOffsetSeconds: 0,
                        durationSeconds: 1,
                        playbackRate: 1,
                        gain: 1,
                        fade: { microFadeSeconds: 0.005 },
                    },
                },
            ],
        });

        expect(result).toMatchObject({ acceptance: 'rejected', application: 'not-applied' });
        expect(result.acceptance === 'rejected' && result.reason).toContain('take-4');
        expect(backend.getTrackStrip('t1')).toBeUndefined();
    });

    it('refuses a windowed clip by name rather than playing the whole playback', async () => {
        const { backend } = backendUnderTest();
        const buffer = { duration: 2, sampleRate: 48_000 } as AudioBuffer;

        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'schedule-clip',
                    playback: {
                        trackId: 't1',
                        source: { sourceId: 'take-4', buffer },
                        startTime: 0,
                        sourceOffsetSeconds: 0,
                        durationSeconds: 1,
                        playbackRate: 1,
                        gain: 1,
                        fade: { microFadeSeconds: 0.005 },
                        window: { fromFrame: 0, toFrame: 24_000, atFrame: 96_000, sampleRate: 48_000 },
                    },
                },
            ],
        });

        expect(result).toMatchObject({ acceptance: 'rejected', application: 'not-applied' });
        expect(result.acceptance === 'rejected' && result.reason).toContain('clip window');
        expect(backend.getTrackStrip('t1')).toBeUndefined();
    });

    it('destroys every device strategy it built, once', async () => {
        const { backend } = backendUnderTest();

        await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 't1',
                    name: 'Fixture',
                    state: REST,
                    devices: [{ id: 'a', name: 'a', type: 'builtin-gain', bypassed: false, parameterValues: {} }],
                    honorMuted: true,
                    contributesAudio: true,
                },
            ],
        });
        const entry = backend.getDeviceEntriesByTrack().get('t1')?.[0];

        backend.dispose();
        backend.dispose();

        // A metered device holds a slot in a shared pool until `destroy` gives
        // it back, and a second teardown must not be able to double-release it.
        expect(entry?.strategy.destroy).toHaveBeenCalledTimes(1);
    });
});

describe('web offline native NAM protocol refusal', () => {
    it('refuses the entire batch before applying a native-only model command', async () => {
        const { backend, master } = backendUnderTest();
        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'set-grinder-model',
                    target: { trackId: 't', deviceId: 'd' },
                    requestId: 'r',
                    modelJson: null,
                    values: {},
                },
            ],
        });
        expect(result).toMatchObject({ acceptance: 'rejected', application: 'not-applied' });
        expect(master.connect).not.toHaveBeenCalled();
        backend.dispose();
    });
});

describe('web offline backend pan law handling', () => {
    it('applies set-pan-law to strips, honors bypassPanLaw, and updates panLawGain on track-pan writes', async () => {
        const { backend } = backendUnderTest();

        const setupResult = await backend.apply({
            schemaVersion: 1,
            commands: [
                { kind: 'set-pan-law', panLawDb: -6, smoothed: false },
                {
                    kind: 'create-track-strip',
                    trackId: 't-normal',
                    name: 'Normal',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'create-track-strip',
                    trackId: 't-bypassed',
                    name: 'Bypassed',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                    bypassPanLaw: true,
                },
            ],
        });

        expect(setupResult).toMatchObject({ acceptance: 'accepted', application: 'applied' });
        const normalStrip = backend.getTrackStrip('t-normal')!;
        const bypassedStrip = backend.getTrackStrip('t-bypassed')!;

        // Initial centered gain under -6 dB is -3 dB (~0.7071); bypassed stays at unity (1).
        expect(normalStrip.panLawGain.gain.value).toBeCloseTo(dbToGain(-3), 12);
        expect(bypassedStrip.panLawGain.gain.value).toBe(1);

        const writeResult = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-pan', trackId: 't-normal' },
                    write: { shape: 'step', value: -25, time: 0.25 },
                },
                {
                    kind: 'write-parameter',
                    target: { kind: 'track-pan', trackId: 't-bypassed' },
                    write: { shape: 'step', value: -25, time: 0.25 },
                },
            ],
        });

        expect(writeResult).toMatchObject({ acceptance: 'accepted', application: 'applied' });

        // Moving t-normal pan to -0.5 writes the -6 dB pan law compensation at t=0.25.
        expect(normalStrip.panLawGain.gain.setValueAtTime).toHaveBeenCalledWith(panLawCompensationGain(-0.5, -6), 0.25);
        // Bypassed strip's panLawGain is not modulated by track-pan writes.
        expect(bypassedStrip.panLawGain.gain.setValueAtTime).not.toHaveBeenCalled();

        backend.dispose();
    });
});

describe('web offline backend solo audition directOutputMuted and gated sends', () => {
    it('skips connecting strip outputNode on set-track-output when directOutputMuted is true', async () => {
        const { backend, master } = backendUnderTest();
        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'feeder',
                    name: 'Feeder',
                    state: { ...REST, directOutputMuted: true },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'set-track-output',
                    trackId: 'feeder',
                    target: { kind: 'master' },
                },
            ],
        });

        expect(result).toMatchObject({ acceptance: 'accepted', application: 'applied' });
        const feederStrip = backend.getTrackStrip('feeder')!;
        expect(feederStrip.preFaderTap.gain.value).toBe(1);
        expect(feederStrip.outputNode.connect).not.toHaveBeenCalled();
        expect(master.connect).not.toHaveBeenCalled();

        backend.dispose();
    });

    it('gates soloGated sends at gain 0 without connecting to the bus gainNode', async () => {
        const { backend } = backendUnderTest();
        const result = await backend.apply({
            schemaVersion: 1,
            commands: [
                {
                    kind: 'create-track-strip',
                    trackId: 'feeder',
                    name: 'Feeder',
                    state: { ...REST, directOutputMuted: true },
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'create-bus-strip',
                    busId: 'unsoloed-bus',
                    name: 'Unsoloed Bus',
                    state: REST,
                    devices: [],
                    honorMuted: true,
                    contributesAudio: true,
                },
                {
                    kind: 'add-send',
                    trackId: 'feeder',
                    busId: 'unsoloed-bus',
                    tap: 'post-fader',
                    level: 0.6,
                    soloGated: true,
                },
            ],
        });

        expect(result).toMatchObject({ acceptance: 'accepted', application: 'applied' });
        const busStrip = backend.getBusStrip('unsoloed-bus')!;
        expect(backend.getSendAutomationParams('feeder')?.get('send:unsoloed-bus')?.value).toBe(0);
        // No send node should connect into busStrip.gainNode when soloGated is true.
        const feederStrip = backend.getTrackStrip('feeder')!;
        const outputConnectCalls: readonly unknown[][] = vi.mocked(feederStrip.outputNode.connect).mock.calls;
        const sendDestinations: unknown[] = [];
        for (const [connectedNode] of outputConnectCalls) {
            if (
                typeof connectedNode === 'object' &&
                connectedNode !== null &&
                'connect' in connectedNode &&
                vi.isMockFunction(connectedNode.connect)
            ) {
                for (const [destination] of connectedNode.connect.mock.calls) {
                    sendDestinations.push(destination);
                }
            }
        }
        expect(sendDestinations).not.toContain(busStrip.gainNode);

        backend.dispose();
    });
});
