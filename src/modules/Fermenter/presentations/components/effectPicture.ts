/**
 * What each effect's picture shows for the values as they are set: its shapes, its words and its axis. An effect
 * that is off is still drawn as its knobs set it, quietly, and one with a mix at a mix that shows them, so that
 * they can be set by eye; its name and words go on saying it is off. Reverb and Output have no picture here.
 */
import {
    fermenterEffectState,
    type FermenterEffect,
    type FermenterEffectValues,
} from '../../models/FermenterEffectChain';
import {
    chorusDelayMs,
    compressorLevelDb,
    compressorMakeupDb,
    delayPulses,
    distortionOutput,
    phaserLevelDb,
    voiceDriveOutput,
} from '../../models/FermenterEffectResponse';
import { eqLevelDb, FERMENTER_EQ_BANDS, type FermenterEqBand } from '../../models/FermenterEqResponse';
import { type EffectPictureShapes, type PictureHandle, type PicturePoint } from '../renderers/drawEffectPicture';
import { filterAxisFrequency, filterAxisShare } from '../renderers/drawFilterCurve';

import {
    formatCompression,
    formatDecibels,
    formatDuration,
    formatHertz,
    formatPercent,
    formatRate,
    formatTenth,
    formatThreshold,
} from './knobValueText';

export type PicturedEffect = 'voice' | 'distortion' | 'compressor' | 'delay' | 'chorus' | 'phaser' | 'eq';

export type AxisLabel = { text: string; share: number };

/** A word at the top right: in the device colour where it names the line drawn in it. */
export type PictureWord = { text: string; accent: boolean };

export type EffectPicture = {
    shapes: EffectPictureShapes;
    /** The canvas's accessible name. */
    name: string;
    words: readonly PictureWord[];
    labels: readonly AxisLabel[];
};

export function isPicturedEffect(effect: FermenterEffect): effect is PicturedEffect {
    return effect !== 'reverb' && effect !== 'output';
}

/**
 * What an effect that is off is drawn at. The phaser's notches are deepest at a mix of 0.5: at 1 only its
 * all-pass stages are heard, which leave a flat line.
 */
const OFF_DRAWN_MIX = {
    voice: {},
    distortion: { distMix: 1 },
    compressor: { compMix: 1 },
    delay: { delayMix: 1 },
    chorus: { chorusMix: 1 },
    phaser: { phaserMix: 0.5 },
    eq: {},
} satisfies Record<PicturedEffect, Partial<FermenterEffectValues>>;

/** The values an effect's picture and its hit area are laid out from. */
export function drawnEffectValues(effect: PicturedEffect, values: FermenterEffectValues): FermenterEffectValues {
    return fermenterEffectState(effect, values).on ? values : { ...values, ...OFF_DRAWN_MIX[effect] };
}

/** A transfer curve's picture runs from -1 to 1 across and from -1.5 to 1.5 up. */
const CURVE_HEIGHT = 1.5;
/** The compressor's picture spans this many dB below full scale, both ways. */
export const COMPRESSOR_RANGE_DB = 60;
/** The delay's picture spans this long. */
export const DELAY_SPAN_MS = 2000;
const CHORUS_SPAN_SECONDS = 2;
const CHORUS_TOP_MS = 16;
const PHASER_TOP_DB = 6;
const PHASER_FOOT_DB = -36;
/** The EQ's picture reaches this many dB above and below 0. */
export const EQ_RANGE_DB = 24;

const span = (count: number): number[] => Array.from({ length: count + 1 }, (_, at) => at / count);

/** The marks along a frequency axis. */
const FREQUENCY_LABELS: readonly AxisLabel[] = [
    { text: '100 Hz', share: filterAxisShare(100) },
    { text: '1 kHz', share: filterAxisShare(1000) },
    { text: '10 kHz', share: filterAxisShare(10_000) },
];

const plainWords = (text: string): PictureWord[] => [{ text, accent: false }];

const curvePoint = (input: number, output: number): PicturePoint => ({
    x: (input + 1) / 2,
    y: (output + CURVE_HEIGHT) / (2 * CURVE_HEIGHT),
});

/** The effect's curve over the straight line of the untouched signal. */
function curveShapes(law: (input: number) => number, quiet: boolean): EffectPictureShapes {
    return {
        quiet,
        grid: { across: [0.5], up: [0.5] },
        lines: [
            { points: [curvePoint(-1, -1), curvePoint(1, 1)], reference: true },
            { points: span(96).map((share) => curvePoint(share * 2 - 1, law(share * 2 - 1))), reference: false },
        ],
        pulses: [],
        dot: null,
    };
}

const CURVE_LABELS: readonly AxisLabel[] = [{ text: 'Input', share: 0.5 }];

function voicePicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('voice', values).on;
    const drive = `drive ${formatTenth(values.voiceDrive)}`;

    return {
        // Drive is the voice's only knob, so while it is off there is no other setting to draw.
        shapes: curveShapes((input) => voiceDriveOutput(input, values), !on),
        name: `Voice drive curve, ${on ? drive : 'off'}`,
        words: plainWords(on ? drive : 'Off'),
        labels: CURVE_LABELS,
    };
}

function distortionPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('distortion', values).on;
    const settings = `drive ${formatTenth(values.distDrive)}, mix ${formatPercent(values.distMix)}`;
    const drawn = drawnEffectValues('distortion', values);

    return {
        shapes: curveShapes((input) => distortionOutput(input, drawn), !on),
        name: `Distortion curve, ${on ? settings : 'off'}`,
        words: plainWords(on ? settings : 'Off'),
        labels: CURVE_LABELS,
    };
}

const compressorShare = (db: number): number => (db + COMPRESSOR_RANGE_DB) / COMPRESSOR_RANGE_DB;

function compressorPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('compressor', values).on;
    const drawn = drawnEffectValues('compressor', values);
    const point = (db: number): PicturePoint => ({
        x: compressorShare(db),
        y: compressorShare(compressorLevelDb(db, drawn)),
    });
    const settings = `threshold ${formatThreshold(values.compThreshold)}, ratio ${formatCompression(values.compRatio)}`;
    const makeup = `makeup ${formatDecibels(compressorMakeupDb(values))}`;
    // The knee stands on a column of its own, so the corner is drawn sharp.
    const inputs = [...span(60).map((share) => (share - 1) * COMPRESSOR_RANGE_DB), values.compThreshold].sort(
        (left, right) => left - right
    );

    return {
        shapes: {
            quiet: !on,
            grid: { across: [1 / 3, 2 / 3], up: [1 / 3, 2 / 3] },
            lines: [
                {
                    points: [
                        { x: 0, y: 0 },
                        { x: 1, y: 1 },
                    ],
                    reference: true,
                },
                { points: inputs.map(point), reference: false },
            ],
            pulses: [],
            dot: point(values.compThreshold),
        },
        name: on
            ? `Compressor curve, ${settings}, mix ${formatPercent(values.compMix)}, ${makeup}`
            : 'Compressor curve, off',
        words: plainWords(on ? `${settings}, ${makeup}` : 'Off'),
        labels: [{ text: 'Input, -60 to 0 dB', share: 0.5 }],
    };
}

function delayPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('delay', values).on;
    const settings = `time ${formatDuration(values.delayTime)}, feedback ${formatPercent(values.delayFeedback)}`;
    const drawn = drawnEffectValues('delay', values);

    return {
        shapes: {
            quiet: !on,
            grid: { across: [0.25, 0.5, 0.75], up: [0.5] },
            lines: [],
            pulses: delayPulses(drawn, DELAY_SPAN_MS).map(({ ms, level }) => ({ x: ms / DELAY_SPAN_MS, y: level })),
            dot: null,
        },
        name: on ? `Delay repeats, ${settings}, mix ${formatPercent(values.delayMix)}` : 'Delay repeats, off',
        words: plainWords(on ? settings : 'Off'),
        labels: [
            { text: '500 ms', share: 0.25 },
            { text: '1 s', share: 0.5 },
            { text: '1.5 s', share: 0.75 },
        ],
    };
}

function chorusPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('chorus', values).on;
    const drawn = drawnEffectValues('chorus', values);
    const sweep = (side: 'left' | 'right'): PicturePoint[] =>
        span(200).map((share) => ({
            x: share,
            y: chorusDelayMs(share * CHORUS_SPAN_SECONDS, side, drawn) / CHORUS_TOP_MS,
        }));
    const settings = `rate ${formatRate(values.chorusRate)}, depth ${formatPercent(values.chorusDepth)}`;
    const sides: PictureWord[] = [
        { text: 'Left', accent: true },
        { text: 'Right', accent: false },
    ];

    return {
        shapes: {
            quiet: !on,
            grid: { across: [0.5], up: [5 / CHORUS_TOP_MS, 10 / CHORUS_TOP_MS, 15 / CHORUS_TOP_MS] },
            lines: [
                { points: sweep('right'), reference: true, secondSide: true },
                { points: sweep('left'), reference: false },
            ],
            pulses: [],
            dot: null,
        },
        name: on
            ? `Chorus sweep of the left and right delay, ${settings}, mix ${formatPercent(values.chorusMix)}`
            : 'Chorus sweep, off',
        words: on ? sides : plainWords('Off'),
        labels: [{ text: '1 s', share: 0.5 }],
    };
}

export const phaserShare = (db: number): number => (db - PHASER_FOOT_DB) / (PHASER_TOP_DB - PHASER_FOOT_DB);

function phaserPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('phaser', values).on;
    const drawn = drawnEffectValues('phaser', values);
    const points = span(320).map((share) => ({
        x: share,
        y: phaserShare(phaserLevelDb(filterAxisFrequency(share), drawn)),
    }));
    const settings = `depth ${formatPercent(values.phaserDepth)}, mix ${formatPercent(values.phaserMix)}`;

    return {
        shapes: {
            quiet: !on,
            grid: { across: [100, 1000, 10_000].map(filterAxisShare), up: [phaserShare(0)] },
            lines: [{ points, reference: false }],
            pulses: [],
            dot: null,
        },
        name: on ? `Phaser response at mid-sweep, ${settings}` : 'Phaser response at mid-sweep, off',
        words: plainWords(on ? 'At mid-sweep' : 'Off'),
        labels: FREQUENCY_LABELS,
    };
}

const eqShare = (db: number): number => (db + EQ_RANGE_DB) / (2 * EQ_RANGE_DB);

/** Where a band's handle stands: at its frequency and gain, whether or not the engine runs it. */
export function eqHandle(values: FermenterEffectValues, band: FermenterEqBand): PictureHandle {
    return { name: band.name, x: filterAxisShare(values[band.frequencyKey]), y: eqShare(values[band.gainKey]) };
}

function eqPicture(values: FermenterEffectValues): EffectPicture {
    const on = fermenterEffectState('eq', values).on;
    // Each band's centre has a column of its own, so that a narrow bell reaches its full height.
    const frequencies = [
        ...span(320).map(filterAxisFrequency),
        ...FERMENTER_EQ_BANDS.map((band) => values[band.frequencyKey]),
    ].sort((left, right) => left - right);
    const points = frequencies.map((frequency) => ({
        x: filterAxisShare(frequency),
        y: eqShare(eqLevelDb(frequency, values)),
    }));
    const settings = FERMENTER_EQ_BANDS.map((band) => {
        const hertz = formatHertz(values[band.frequencyKey]);
        const gain = formatDecibels(values[band.gainKey]);
        return `${band.name.toLowerCase()} ${hertz} ${gain} Q ${formatTenth(values[band.qKey])}`;
    }).join(', ');

    return {
        shapes: {
            quiet: !on,
            grid: { across: [100, 1000, 10_000].map(filterAxisShare), up: [12, 0, -12].map(eqShare) },
            lines: [{ points, reference: false }],
            pulses: [],
            dot: null,
            handles: FERMENTER_EQ_BANDS.map((band) => eqHandle(values, band)),
        },
        name: on ? `EQ curve, ${settings}` : `EQ curve, off, ${settings}`,
        words: on ? [] : plainWords('Off'),
        labels: FREQUENCY_LABELS,
    };
}

const PICTURES = {
    voice: voicePicture,
    distortion: distortionPicture,
    compressor: compressorPicture,
    delay: delayPicture,
    chorus: chorusPicture,
    phaser: phaserPicture,
    eq: eqPicture,
} satisfies Record<PicturedEffect, (values: FermenterEffectValues) => EffectPicture>;

export function effectPicture(effect: PicturedEffect, values: FermenterEffectValues): EffectPicture {
    return PICTURES[effect](values);
}
