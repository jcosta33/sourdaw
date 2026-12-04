/**
 * An offline render reads every device's fixed latency from what its type has
 * by construction, never from the live registry (#7639).
 *
 * A Faust module reports into that registry only after its live node loads,
 * and the entry is cleared when the device is destroyed or the graph resets.
 * A render started before the load compensated a Faust Brick-Wall Limiter as 0
 * and the next export compensated 10 ms, so the two files differed.
 *
 * One table row per device kind, read at both common rates, once with an empty
 * registry and once with the registry holding a figure no kind has.
 */

import { beforeEach, describe, expect, it } from 'vitest';

import { type Track } from '#/modules/Arrangement/stores';
import { getPlatformPlugins } from '#/modules/Arrangement/useCases';
import { getFaustModuleLatencyMs, isFaustModule, registerBuiltinFaustDSP } from '#/modules/PluginHost/useCases';

import { LATENT_BUILTIN_DEVICE_TYPES } from '../../../models/LatentBuiltinDevices';
import { externalLatencyRegistry } from '../../latencyCompensation/compensation/externalLatencyRegistry';
import { getCompensationDelay } from '../../latencyCompensation/compensation/getCompensationDelay';
import { deviceLatencyMap, WORKLET_BLOCK_SIZE } from '../../latencyCompensation/compensation/helpers';
import { type LatencyCompensationInput } from '../../latencyCompensation/compensation/LatencyCompensationInput';
import { captureFixedDeviceLatencyMs } from '../captureFixedDeviceLatencyMs';

registerBuiltinFaustDSP();

const DEVICE_ID = 'device-1';
/** A figure no device kind has, so a read of the registry cannot pass for a fixed figure. */
const STALE_REPORT_MS = 25;
const LIMITER = 'faust-brick-wall-limiter';
const SIDECHAIN = 'builtin-sidechain-compressor';

function track(id: string, devices: Track['devices']): Track {
    return {
        id,
        name: id,
        kind: 'audio',
        muted: false,
        soloed: false,
        armed: false,
        gain: 1,
        pan: 0,
        color: '#ffffff',
        clips: [],
        devices,
        sends: [],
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
        activeAlternativeId: 'alt-1',
        alternatives: [{ id: 'alt-1', name: 'Alternative 1', clips: [] }],
        vcaGroupId: null,
        midiOutputTrackId: null,
        followChordTrack: false,
        midiFx: [],
    };
}

function deviceTrack(trackId: string, deviceId: string, type: string): Track {
    return track(trackId, [{ id: deviceId, name: type, type, bypassed: false, parameterValues: {} }]);
}

function captureOne(type: string, sampleRate: number): number | undefined {
    return captureFixedDeviceLatencyMs([deviceTrack('t', DEVICE_ID, type)], sampleRate).get(DEVICE_ID);
}

function blockMs(sampleRate: number): number {
    return (WORKLET_BLOCK_SIZE / sampleRate) * 1000;
}

/** Every device the product offers, under a stubbed native runtime that is the catalog's superset. */
function readFullDeviceCatalog(): string[] {
    Object.defineProperty(window, 'sourdaw', { value: {}, configurable: true });
    try {
        return getPlatformPlugins().map((descriptor) => descriptor.id);
    } finally {
        Reflect.deleteProperty(window, 'sourdaw');
    }
}

type FixedRow = { kind: string; type: string; at44100: number; at48000: number };

function fixed(kind: string, type: string, ms: number): FixedRow {
    return { kind, type, at44100: ms, at48000: ms };
}

const CATALOG = readFullDeviceCatalog();
const LATENT = new Set<string>(LATENT_BUILTIN_DEVICE_TYPES);
const FAUST_IDS = CATALOG.filter((id) => isFaustModule(id));
const LISTED_BUILTINS = Object.keys(deviceLatencyMap).filter((type) => type !== SIDECHAIN);
const CLAIMED = new Set<string>([...LATENT, ...FAUST_IDS, ...LISTED_BUILTINS, SIDECHAIN]);

/**
 * The latency each kind has at the render's rate. A known device with no
 * entry delays nothing: no live device reports one for it (only the latent
 * built-ins, Faust modules and hosted plugins ever report into the registry),
 * so an entry-less figure is the same 0 live compensation reads.
 */
const FIXED_ROWS: readonly FixedRow[] = [
    fixed('Faust module with a delay line', LIMITER, 10),
    ...FAUST_IDS.filter((id) => id !== LIMITER).map((id) => fixed('Faust module without a delay line', id, 0)),
    fixed('Web Audio built-in without lookahead', 'builtin-eq', 0),
    fixed('Web Audio built-in without lookahead', 'builtin-reverb', 0),
    fixed('Web Audio built-in without lookahead', 'builtin-delay', 0),
    fixed('Web Audio built-in without lookahead', 'builtin-gain', 0),
    fixed('Web Audio dynamics lookahead', 'builtin-compressor', 6),
    fixed('Web Audio dynamics lookahead', 'builtin-limiter', 6),
    fixed('Web Audio dynamics lookahead', 'builtin-deesser', 6),
    {
        kind: 'sidechain compressor, one worklet block',
        type: SIDECHAIN,
        at44100: (128 / 44_100) * 1000,
        at48000: (128 / 48_000) * 1000,
    },
    fixed('hosted plugin', 'external-plugin', 0),
    ...CATALOG.filter((id) => !CLAIMED.has(id)).map((id) => fixed('known device with no latency entry', id, 0)),
    fixed('type no catalog knows', 'Drum Comp', 0),
];

describe('offline capture of fixed device latency reads no live registry (#7639)', () => {
    beforeEach(() => {
        externalLatencyRegistry.clear();
    });

    it('covers every kind the table names, so an emptied cohort cannot pass vacuously', () => {
        expect(LISTED_BUILTINS).toEqual([
            'builtin-eq',
            'builtin-compressor',
            'builtin-limiter',
            'builtin-deesser',
            'builtin-reverb',
            'builtin-delay',
            'builtin-gain',
        ]);
        expect(FAUST_IDS).toContain(LIMITER);
        expect(FIXED_ROWS.filter((row) => row.kind === 'known device with no latency entry').length).toBeGreaterThan(5);
    });

    describe.each([
        ['an empty registry', undefined],
        [`a registry holding ${STALE_REPORT_MS} ms`, STALE_REPORT_MS],
    ])('with %s', (_label, report) => {
        beforeEach(() => {
            if (report !== undefined) {
                externalLatencyRegistry.set(DEVICE_ID, report);
            }
        });

        it.each(FIXED_ROWS)('$kind: $type reads its fixed figure', ({ type, at44100, at48000 }) => {
            expect([captureOne(type, 44_100), captureOne(type, 48_000)]).toEqual([at44100, at48000]);
        });

        it.each([...LATENT_BUILTIN_DEVICE_TYPES])('latent built-in %s is left for the render to resolve', (type) => {
            expect(captureOne(type, 48_000)).toBeUndefined();
        });
    });

    it.each([undefined, 0, STALE_REPORT_MS])(
        'compensates a Faust limiter by 10 ms when the registry holds %s, as the compiled module gives',
        (report) => {
            if (report !== undefined) {
                externalLatencyRegistry.set('limiter-1', report);
            }
            const tracks = [deviceTrack('mix', 'limiter-1', LIMITER), track('dry', [])];
            const input: LatencyCompensationInput = {
                tracks,
                routes: [],
                deviceLatencyMs: captureFixedDeviceLatencyMs(tracks, 48_000),
            };

            expect(input.deviceLatencyMs.get('limiter-1')).toBe(getFaustModuleLatencyMs(LIMITER));
            expect(input.deviceLatencyMs.get('limiter-1')).toBe(10);
            expect({
                dry: getCompensationDelay('dry', undefined, undefined, input),
                mix: getCompensationDelay('mix', undefined, undefined, input),
            }).toEqual({ dry: 0.01, mix: 0 });
        }
    );

    it('reads one worklet block at the render rate for the sidechain compressor, whatever the registry holds', () => {
        externalLatencyRegistry.set(DEVICE_ID, STALE_REPORT_MS);

        expect(captureOne(SIDECHAIN, 96_000)).toBe(blockMs(96_000));
        expect(captureOne(SIDECHAIN, 96_000)).toBe((128 / 96_000) * 1000);
    });
});
