import { beforeEach, describe, expect, it, vi } from 'vitest';

import { desktopInvoke, isDesktopRuntime } from '#/utils/desktopBridge';

import { getEngineTransportPosition } from '../getEngineTransportPosition';

vi.mock('#/utils/desktopBridge', () => ({
    desktopInvoke: vi.fn(),
    isDesktopRuntime: vi.fn(() => true),
}));

/**
 * The exact payload `engine_transport_position` emits. Pinned against the Rust
 * wire-shape test in `crates/sourdaw-native/src/commands/engine_transport.rs`,
 * because the mirror type is hand-maintained on both sides.
 */
const NATIVE_PAYLOAD = {
    captureClock: null,
    captureClockQuery: null,
    running: true,
    playing: true,
    positionSeconds: 1.5,
    playheadFrame: 72_000,
    loopWraps: 2,
    batchesApplied: 11,
    tempo: 128,
    timeSigNum: 5,
    timeSigDenom: 4,
    masterPeak: 0.5,
    stripPeaks: { 'strip-a': 0.25, 'strip-b': 0.75 },
    tunerTelemetry: {
        'd-tuner': {
            active: true,
            frequency: 440.5,
            cents: -2.5,
            confidence: 0.75,
            noteIndex: 9,
            octave: 4,
            midiNote: 69,
        },
    },
    fermenterTelemetry: {
        'd-fermenter': {
            activeVoices: 3,
            peakL: 0.5,
            peakR: 0.25,
            scope: Array.from({ length: 128 }, (_, index) => index / 128),
        },
    },
};

describe('getEngineTransportPosition', () => {
    beforeEach(() => {
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockReset();
    });

    it.each([
        [{}, true],
        [{ a: 'ready', b: 'invalid' }, undefined],
        [undefined, undefined],
    ] as const)('only marks complete readiness evidence for a native table %j', async (readiness, complete) => {
        vi.mocked(desktopInvoke).mockResolvedValue({ ...NATIVE_PAYLOAD, clapAuxReturnReadiness: readiness });
        expect((await getEngineTransportPosition()).clapAuxReturnReadinessComplete).toBe(complete);
    });

    it.each([
        { wire: 'ready', expected: 'ready' },
        { wire: 'needs-latency-alignment', expected: 'needs-latency-alignment' },
        { wire: 'activation-invalidated', expected: 'activation-invalidated' },
        { wire: 'unknown', expected: undefined },
    ])('parses only a recognized CLAP return observation ($wire)', async ({ wire, expected }) => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            ...NATIVE_PAYLOAD,
            clapAuxReturnReadiness: { a: wire, b: 'ready', ignored: 7 },
        });

        expect((await getEngineTransportPosition()).clapAuxReturnReadiness).toEqual(
            expected ? { a: expected, b: 'ready' } : { b: 'ready' }
        );
    });

    it.each(['estimated', 'degraded'] as const)(
        'retains a %s callback presentation date independently of a later query bracket',
        async (quality) => {
            const captureClock = {
                epoch: 7,
                streamEpoch: 2,
                sampleRate: 48000,
                presentationSeconds: 12.25,
                quality,
                uncertaintySeconds: null,
            };
            const captureClockQuery = { epoch: 7, enteredSeconds: 12.3, leavingSeconds: 12.35 };
            vi.mocked(desktopInvoke).mockResolvedValue({ ...NATIVE_PAYLOAD, captureClock, captureClockQuery });

            const position = await getEngineTransportPosition();

            expect(position).toMatchObject({ captureClock, captureClockQuery });
        }
    );

    it.each([
        { label: 'null', positionSeconds: null },
        { label: 'undefined', positionSeconds: undefined },
        { label: 'string', positionSeconds: '1.5' },
        { label: 'NaN', positionSeconds: Number.NaN },
        { label: 'positive infinity', positionSeconds: Number.POSITIVE_INFINITY },
        { label: 'negative infinity', positionSeconds: Number.NEGATIVE_INFINITY },
    ])(
        'drops dated capture timing for a $label position while keeping the display fallback',
        async ({ positionSeconds }) => {
            const captureClock = {
                epoch: 7,
                streamEpoch: 2,
                sampleRate: 48000,
                presentationSeconds: 12.25,
                quality: 'estimated',
                uncertaintySeconds: null,
            };
            const captureClockQuery = { epoch: 7, enteredSeconds: 12.3, leavingSeconds: 12.35 };
            vi.mocked(desktopInvoke).mockResolvedValue({
                ...NATIVE_PAYLOAD,
                positionSeconds,
                captureClock,
                captureClockQuery,
            });

            const position = await getEngineTransportPosition();

            expect(position.positionSeconds).toBe(0);
            expect(position.captureClock).toBeNull();
            expect(position.captureClockQuery).toEqual(captureClockQuery);
        }
    );

    it.each([0, 1.5, -1.5])('retains dated capture timing for the finite position %s', async (positionSeconds) => {
        const captureClock = {
            epoch: 7,
            streamEpoch: 2,
            sampleRate: 48000,
            presentationSeconds: 12.25,
            quality: 'estimated',
            uncertaintySeconds: null,
        };
        const captureClockQuery = { epoch: 7, enteredSeconds: 12.3, leavingSeconds: 12.35 };
        vi.mocked(desktopInvoke).mockResolvedValue({
            ...NATIVE_PAYLOAD,
            positionSeconds,
            captureClock,
            captureClockQuery,
        });

        const position = await getEngineTransportPosition();

        expect(position.positionSeconds).toBe(positionSeconds);
        expect(position.captureClock).toEqual(captureClock);
        expect(position.captureClockQuery).toEqual(captureClockQuery);
    });

    it.each([
        { captureClock: undefined, captureClockQuery: undefined },
        {
            captureClock: {
                epoch: 1,
                streamEpoch: 1,
                sampleRate: 0,
                presentationSeconds: 1,
                quality: 'estimated',
                uncertaintySeconds: null,
            },
            captureClockQuery: { epoch: 1, enteredSeconds: 2, leavingSeconds: 3 },
        },
        {
            captureClock: {
                epoch: 1,
                streamEpoch: 1,
                sampleRate: 48000,
                presentationSeconds: Number.NaN,
                quality: 'estimated',
                uncertaintySeconds: null,
            },
            captureClockQuery: { epoch: 1, enteredSeconds: 2, leavingSeconds: 3 },
        },
        {
            captureClock: {
                epoch: 1,
                streamEpoch: 1,
                sampleRate: 48000,
                presentationSeconds: 1,
                quality: 'exact',
                uncertaintySeconds: null,
            },
            captureClockQuery: { epoch: 1, enteredSeconds: 2, leavingSeconds: 3 },
        },
        {
            captureClock: {
                epoch: 1,
                streamEpoch: 1,
                sampleRate: 48000,
                presentationSeconds: 1,
                quality: 'estimated',
                uncertaintySeconds: -1,
            },
            captureClockQuery: { epoch: 1, enteredSeconds: 2, leavingSeconds: 3 },
        },
        {
            captureClock: {
                epoch: 1,
                streamEpoch: 1,
                sampleRate: 48000,
                presentationSeconds: 1,
                quality: 'estimated',
                uncertaintySeconds: null,
            },
            captureClockQuery: { epoch: 2, enteredSeconds: 2, leavingSeconds: 3 },
        },
        {
            captureClock: {
                epoch: 1,
                streamEpoch: 1,
                sampleRate: 48000,
                presentationSeconds: 1,
                quality: 'estimated',
                uncertaintySeconds: null,
            },
            captureClockQuery: { epoch: 1, enteredSeconds: 3, leavingSeconds: 2 },
        },
    ])('keeps unusable capture timing unavailable without changing cursor fields (%#)', async (timing) => {
        vi.mocked(desktopInvoke).mockResolvedValue({ ...NATIVE_PAYLOAD, ...timing });
        const position = await getEngineTransportPosition();
        expect(position.captureClock).toBeNull();
        expect(position.positionSeconds).toBe(NATIVE_PAYLOAD.positionSeconds);
        expect(position.batchesApplied).toBe(NATIVE_PAYLOAD.batchesApplied);
    });

    it.each(['playheadFrame', 'loopWraps', 'batchesApplied'] as const)(
        'rejects malformed paired %s without replacing its display fallback',
        async (field) => {
            for (const invalid of [null, Number.NaN, -1, 0.5]) {
                vi.mocked(desktopInvoke).mockResolvedValue({
                    ...NATIVE_PAYLOAD,
                    [field]: invalid,
                    captureClock: {
                        epoch: 7,
                        streamEpoch: 2,
                        sampleRate: 48000,
                        presentationSeconds: 12.25,
                        quality: 'estimated',
                        uncertaintySeconds: null,
                    },
                    captureClockQuery: { epoch: 7, enteredSeconds: 12.3, leavingSeconds: 12.35 },
                });
                const position = await getEngineTransportPosition();
                expect(position.captureClock).toBeNull();
                expect(position.positionSeconds).toBe(1.5);
            }
        }
    );

    it('reads the native payload onto its own fields', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue(NATIVE_PAYLOAD);

        await expect(getEngineTransportPosition()).resolves.toEqual(NATIVE_PAYLOAD);
        expect(desktopInvoke).toHaveBeenCalledWith('engine_transport_position');
    });

    it('keeps an exact live identity and distinguishes an empty slot from a legacy reply', async () => {
        const identity = 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:9007199254740993';
        vi.mocked(desktopInvoke).mockResolvedValue({ ...NATIVE_PAYLOAD, engineIncarnation: identity });
        expect((await getEngineTransportPosition()).engineIncarnation).toBe(identity);
        vi.mocked(desktopInvoke).mockResolvedValue({
            ...NATIVE_PAYLOAD,
            running: false,
            playing: false,
            batchesApplied: 0,
            engineIncarnation: null,
        });
        expect((await getEngineTransportPosition()).engineIncarnation).toBeNull();
        vi.mocked(desktopInvoke).mockResolvedValue(NATIVE_PAYLOAD);
        expect(await getEngineTransportPosition()).not.toHaveProperty('engineIncarnation');
    });

    it('drops an unusable witness without breaking ordinary legacy position fields', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({ ...NATIVE_PAYLOAD, engineIncarnation: 'engine:42' });
        const position = await getEngineTransportPosition();
        expect(position).toEqual(NATIVE_PAYLOAD);
        expect(position).not.toHaveProperty('engineIncarnation');
    });

    it.each([
        { running: 'stopped', playing: false, batchesApplied: 0 },
        { running: false, playing: 'stopped', batchesApplied: 0 },
        { running: false, playing: false, batchesApplied: 'zero' },
        { running: false, playing: false, batchesApplied: Number.POSITIVE_INFINITY },
        { running: false, playing: false, batchesApplied: Number.MAX_SAFE_INTEGER + 1 },
        { running: false, playing: false, batchesApplied: 42 },
        { running: true, playing: false, batchesApplied: 0 },
        { running: false, playing: true, batchesApplied: 0 },
        {},
    ])('withholds a readiness witness over malformed raw facts while retaining ordinary fallback: %o', async (raw) => {
        vi.mocked(desktopInvoke).mockResolvedValue({ engineIncarnation: null, ...raw });
        const reading = await getEngineTransportPosition();
        expect(reading).not.toHaveProperty('engineIncarnation');
        expect(typeof reading.running).toBe('boolean');
        expect(typeof reading.playing).toBe('boolean');
        expect(Number.isFinite(reading.batchesApplied)).toBe(true);
    });

    it.each([
        { running: 'running' },
        { playing: 1 },
        { batchesApplied: 'eleven' },
        { batchesApplied: Number.POSITIVE_INFINITY },
        { batchesApplied: Number.MAX_SAFE_INTEGER + 1 },
        { batchesApplied: -1 },
    ])(
        'withholds a live identity over malformed readiness facts without dropping ordinary telemetry: %o',
        async (raw) => {
            vi.mocked(desktopInvoke).mockResolvedValue({
                ...NATIVE_PAYLOAD,
                engineIncarnation: 'dc0f62d1-dc26-4c5c-81db-36130c1466e4:42',
                ...raw,
            });
            const reading = await getEngineTransportPosition();
            expect(reading).not.toHaveProperty('engineIncarnation');
            expect(reading.positionSeconds).toBe(1.5);
            expect(reading.stripPeaks).toEqual(NATIVE_PAYLOAD.stripPeaks);
            expect(reading.tunerTelemetry).toEqual(NATIVE_PAYLOAD.tunerTelemetry);
        }
    );

    it('reports the stopped shape in a browser build without reaching the bridge', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        const position = await getEngineTransportPosition();

        expect(position.running).toBe(false);
        expect(position.playing).toBe(false);
        expect(desktopInvoke).not.toHaveBeenCalled();
    });

    it('reads a missing or non-numeric field as zero rather than as a position', async () => {
        // A cursor drawn from `NaN` or `undefined` disappears; a stale build
        // answering an older shape must degrade to the song start instead.
        vi.mocked(desktopInvoke).mockResolvedValue({ running: true, playing: true, positionSeconds: 'soon' });

        const position = await getEngineTransportPosition();

        expect(position.running).toBe(true);
        expect(position.positionSeconds).toBe(0);
        expect(position.loopWraps).toBe(0);
        expect(position.batchesApplied).toBe(0);
        expect(position.masterPeak).toBe(0);
        expect(position.stripPeaks).toEqual({});
        expect(position.tunerTelemetry).toEqual({});
    });

    it('keeps only finite-number strip peaks, on their own keys', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            stripPeaks: { 'strip-a': 0.25, 'strip-b': 'loud', 'strip-c': Number.NaN, 'strip-d': null },
        });

        const position = await getEngineTransportPosition();

        expect(position.stripPeaks).toEqual({ 'strip-a': 0.25 });
    });

    it('keeps an infinite native peak as a reading instead of silence', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            masterPeak: Number.POSITIVE_INFINITY,
            stripPeaks: { 'strip-a': Number.POSITIVE_INFINITY, 'strip-b': 0.5 },
        });

        const position = await getEngineTransportPosition();

        expect(position.masterPeak).toBe(Number.POSITIVE_INFINITY);
        expect(position.stripPeaks).toEqual({ 'strip-a': Number.POSITIVE_INFINITY, 'strip-b': 0.5 });
    });

    it('keeps a zero peak as a reading: silence is a measurement', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            masterPeak: 0,
            stripPeaks: { 'strip-a': 0, 'strip-b': 0.5 },
        });

        const position = await getEngineTransportPosition();

        expect(position.masterPeak).toBe(0);
        expect(position.stripPeaks).toEqual({ 'strip-a': 0, 'strip-b': 0.5 });
    });

    it('reads the native "Infinity" token as an infinite peak', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            masterPeak: 'Infinity',
            stripPeaks: { 'strip-a': 'Infinity', 'strip-b': 0.5 },
        });

        const position = await getEngineTransportPosition();

        expect(position.masterPeak).toBe(Number.POSITIVE_INFINITY);
        expect(position.stripPeaks).toEqual({ 'strip-a': Number.POSITIVE_INFINITY, 'strip-b': 0.5 });
    });

    it.each([
        { label: 'NaN', peak: Number.NaN },
        { label: 'negative', peak: -1 },
        { label: 'negative infinity', peak: Number.NEGATIVE_INFINITY },
        { label: 'numeric string', peak: '0.5' },
        { label: 'inf token', peak: 'inf' },
        { label: 'negative infinity token', peak: '-Infinity' },
        { label: 'null', peak: null },
    ])('rejects a $label peak: master reads zero and the strip entry is dropped', async ({ peak }) => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            masterPeak: peak,
            stripPeaks: { 'strip-a': peak, 'strip-b': 0.5 },
        });

        const position = await getEngineTransportPosition();

        expect(position.masterPeak).toBe(0);
        expect(position.stripPeaks).toEqual({ 'strip-b': 0.5 });
    });

    it('reports no strip peaks when the field is missing or not an object', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({ running: true, playing: true, stripPeaks: 'not-an-object' });

        const position = await getEngineTransportPosition();

        expect(position.stripPeaks).toEqual({});
    });

    // An inactive reading is a reading: a tuner that has stopped hearing a
    // note publishes `active: false`, and the panel has to show that rather
    // than hold the last pitch it saw. So it survives the read like any other.
    it('keeps a well-formed tuner reading, active or not, on its own key', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            tunerTelemetry: {
                'd-heard': {
                    active: true,
                    frequency: 440.5,
                    cents: -2.5,
                    confidence: 0.75,
                    noteIndex: 9,
                    octave: 4,
                    midiNote: 69,
                },
                'd-silent': {
                    active: false,
                    frequency: 0,
                    cents: 0,
                    confidence: 0,
                    noteIndex: 0,
                    octave: 0,
                    midiNote: 0,
                },
            },
        });

        const position = await getEngineTransportPosition();

        expect(position.tunerTelemetry).toEqual({
            'd-heard': {
                active: true,
                frequency: 440.5,
                cents: -2.5,
                confidence: 0.75,
                noteIndex: 9,
                octave: 4,
                midiNote: 69,
            },
            'd-silent': {
                active: false,
                frequency: 0,
                cents: 0,
                confidence: 0,
                noteIndex: 0,
                octave: 0,
                midiNote: 0,
            },
        });
    });

    // Dropped whole rather than filled in: a reading missing a field, or
    // carrying a non-finite or wrongly typed one, would put a number in front
    // of the musician that no analyser computed, and the needle could not say
    // which of its fields it made up.
    it('drops a malformed tuner reading rather than coercing it', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            tunerTelemetry: {
                'd-ok': {
                    active: true,
                    frequency: 440,
                    cents: 0,
                    confidence: 1,
                    noteIndex: 9,
                    octave: 4,
                    midiNote: 69,
                },
                'd-no-flag': {
                    active: 1,
                    frequency: 440,
                    cents: 0,
                    confidence: 1,
                    noteIndex: 9,
                    octave: 4,
                    midiNote: 69,
                },
                'd-nan': {
                    active: true,
                    frequency: Number.NaN,
                    cents: 0,
                    confidence: 1,
                    noteIndex: 9,
                    octave: 4,
                    midiNote: 69,
                },
                'd-short': { active: true, frequency: 440, cents: 0 },
                'd-not-an-object': 440,
            },
        });

        const position = await getEngineTransportPosition();

        expect(Object.keys(position.tunerTelemetry)).toEqual(['d-ok']);
    });

    it('reports no tuner readings when the field is missing or not an object', async () => {
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            tunerTelemetry: 'not-an-object',
        });

        const position = await getEngineTransportPosition();

        expect(position.tunerTelemetry).toEqual({});
    });

    it('keeps a well-formed fermenter reading with its 128-sample scope', async () => {
        const scope = Array.from({ length: 128 }, (_, index) => index / 128);
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            fermenterTelemetry: {
                'd-fermenter': {
                    activeVoices: 3,
                    peakL: 0.5,
                    peakR: 'Infinity',
                    scope,
                },
            },
        });

        const position = await getEngineTransportPosition();

        expect(position.fermenterTelemetry).toEqual({
            'd-fermenter': {
                activeVoices: 3,
                peakL: 0.5,
                peakR: Number.POSITIVE_INFINITY,
                scope,
            },
        });
    });

    it('drops a malformed fermenter reading whole rather than coercing it', async () => {
        const scope = Array.from({ length: 128 }, (_, index) => index / 128);
        const reading = { activeVoices: 3, peakL: 0.5, peakR: 0.25, scope };
        vi.mocked(desktopInvoke).mockResolvedValue({
            running: true,
            playing: true,
            fermenterTelemetry: {
                'd-ok': reading,
                'd-missing-scope': { activeVoices: 3, peakL: 0.5, peakR: 0.25 },
                'd-short-scope': { ...reading, scope: scope.slice(0, 127) },
                'd-long-scope': { ...reading, scope: [...scope, 1] },
                'd-nan-scope': { ...reading, scope: scope.map((sample, index) => (index === 4 ? Number.NaN : sample)) },
                'd-infinite-scope': {
                    ...reading,
                    scope: scope.map((sample, index) => (index === 4 ? Number.POSITIVE_INFINITY : sample)),
                },
                'd-negative-voices': { ...reading, activeVoices: -1 },
                'd-fractional-voices': { ...reading, activeVoices: 1.5 },
                'd-unsafe-voices': { ...reading, activeVoices: Number.MAX_SAFE_INTEGER + 1 },
                'd-string-voices': { ...reading, activeVoices: '3' },
                'd-negative-peak': { ...reading, peakL: -0.5 },
                'd-nan-peak': { ...reading, peakR: Number.NaN },
                'd-not-an-object': 3,
            },
        });

        const position = await getEngineTransportPosition();

        expect(position.fermenterTelemetry).toEqual({ 'd-ok': reading });
    });

    it.each([undefined, 'not-an-object', null])(
        'reports no fermenter readings when the field is %j',
        async (fermenterTelemetry) => {
            vi.mocked(desktopInvoke).mockResolvedValue({
                running: true,
                playing: true,
                fermenterTelemetry,
            });

            const position = await getEngineTransportPosition();

            expect(position.fermenterTelemetry).toEqual({});
        }
    );

    it('reports an empty fermenter map in the stopped shape', async () => {
        vi.mocked(isDesktopRuntime).mockReturnValue(false);

        const position = await getEngineTransportPosition();

        expect(position.fermenterTelemetry).toEqual({});
    });
});

describe('native Grinder callback identity', () => {
    it('reads exact engine/model identity and never launders malformed model readback', async () => {
        const receipt = {
            trackId: 't',
            deviceId: 'd',
            engineId: '9007199254740993',
            targetGeneration: '42',
            requestId: 'r',
            contentHash: 'a'.repeat(64),
        };
        vi.mocked(isDesktopRuntime).mockReturnValue(true);
        vi.mocked(desktopInvoke).mockResolvedValue({
            ...NATIVE_PAYLOAD,
            engineId: receipt.engineId,
            grinderModels: [receipt],
        });
        expect(await getEngineTransportPosition()).toMatchObject({
            engineId: receipt.engineId,
            grinderModels: [receipt],
        });
        vi.mocked(desktopInvoke).mockResolvedValue({
            ...NATIVE_PAYLOAD,
            engineId: 9007199254740992,
            grinderModels: [{ ...receipt, targetGeneration: '01' }],
        });
        const malformed = await getEngineTransportPosition();
        expect(malformed.engineId).toBeUndefined();
        expect(malformed.grinderModels).toBeUndefined();
    });
});
