import { mulberry32 } from './prng';

export const DEFAULT_SCALE_TRACK_COUNTS = [30, 100, 300] as const;
export const DEFAULT_SCALE_SEED = 11028;
export const DEFAULT_BUFFER_SIZES = [64, 128, 256, 512] as const;
export const DEFAULT_DURATION_BEATS = 16;

export type ScaleAudioAssetKey = 'bass' | 'vocal-a' | 'chord' | 'kick' | 'pad';

export type ScaleBusPlan = {
    id: string;
    name: string;
    gain: number;
    deviceTypes: readonly string[];
};

export type ScaleMidiNotePlan = {
    id: string;
    pitch: number;
    startBeat: number;
    duration: number;
    velocity: number;
};

export type ScaleClipPlan =
    | {
          id: string;
          name: string;
          type: 'audio';
          startBeat: number;
          endBeat: number;
          audioAssetKey: ScaleAudioAssetKey;
      }
    | {
          id: string;
          name: string;
          type: 'midi';
          startBeat: number;
          endBeat: number;
          notes: readonly ScaleMidiNotePlan[];
      };

export type ScaleSendPlan = {
    busId: string;
    level: number;
    preFader: boolean;
};

export type ScaleAutomationPointPlan = {
    id: string;
    beat: number;
    value: number;
};

export type ScaleAutomationLanePlan = {
    id: string;
    parameterId: 'gain' | 'pan';
    parameterName: 'Volume' | 'Pan';
    points: readonly ScaleAutomationPointPlan[];
};

export type ScaleTrackPlan = {
    id: string;
    name: string;
    kind: 'audio' | 'midi';
    gain: number;
    pan: number;
    deviceTypes: readonly string[];
    sends: readonly ScaleSendPlan[];
    clips: readonly ScaleClipPlan[];
    automationLanes: readonly ScaleAutomationLanePlan[];
};

export type ScaleProjectPlan = {
    seed: number;
    trackCount: number;
    durationBeats: number;
    tempoBpm: number;
    sampleRate: number;
    buses: readonly ScaleBusPlan[];
    tracks: readonly ScaleTrackPlan[];
};

export type CreateScaleProjectPlanOptions = {
    trackCount: number;
    seed?: number;
    durationBeats?: number;
};

const AUDIO_ASSET_KEYS: readonly ScaleAudioAssetKey[] = ['bass', 'vocal-a', 'chord', 'kick', 'pad'];

const EFFECT_DEVICE_POOL: readonly string[] = [
    'builtin-eq',
    'gluten',
    'builtin-filter',
    'crust',
    'builtin-delay',
    'transient-shaper',
    'builtin-bitcrusher',
    'builtin-chorus',
];

const INSTRUMENT_DEVICE_POOL: readonly string[] = ['fermenter', 'grand-boule', 'builtin-synth'];

function roundMetric(value: number, decimals = 4): number {
    const scale = 10 ** decimals;
    return Math.round(value * scale) / scale;
}

function buildDistinctEffects(prng: ReturnType<typeof mulberry32>, count: number): string[] {
    const chosen: string[] = [];
    while (chosen.length < count) {
        const candidate = prng.pick(EFFECT_DEVICE_POOL);
        if (!chosen.includes(candidate)) {
            chosen.push(candidate);
        }
    }
    return chosen;
}

function buildClipsForTrack(
    trackIndex: number,
    kind: 'audio' | 'midi',
    durationBeats: number,
    prng: ReturnType<typeof mulberry32>
): ScaleClipPlan[] {
    const clipCount = prng.nextInt(2, 4);
    const slotSpan = durationBeats / clipCount;
    const clips: ScaleClipPlan[] = [];

    for (let clipIdx = 0; clipIdx < clipCount; clipIdx += 1) {
        const startBeat = roundMetric(clipIdx * slotSpan);
        const rawEnd = roundMetric((clipIdx + 1) * slotSpan - 0.125);
        const endBeat = Math.max(startBeat + 0.5, Math.min(durationBeats, rawEnd));
        const clipId = `scale-clip-${trackIndex + 1}-${clipIdx + 1}`;
        const clipName = `${kind === 'audio' ? 'Audio' : 'MIDI'} ${trackIndex + 1}.${clipIdx + 1}`;

        if (kind === 'audio') {
            clips.push({
                id: clipId,
                name: clipName,
                type: 'audio',
                startBeat,
                endBeat,
                audioAssetKey: prng.pick(AUDIO_ASSET_KEYS),
            });
            continue;
        }

        const clipSpan = endBeat - startBeat;
        const noteCount = prng.nextInt(4, 6);
        const step = clipSpan / noteCount;
        const notes: ScaleMidiNotePlan[] = [];
        for (let noteIdx = 0; noteIdx < noteCount; noteIdx += 1) {
            notes.push({
                id: `${clipId}-n-${noteIdx + 1}`,
                pitch: prng.nextInt(44, 79),
                startBeat: roundMetric(noteIdx * step),
                duration: roundMetric(Math.max(0.125, step * 0.7)),
                velocity: prng.nextInt(64, 118),
            });
        }
        clips.push({
            id: clipId,
            name: clipName,
            type: 'midi',
            startBeat,
            endBeat,
            notes,
        });
    }

    return clips;
}

function buildAutomationLane(
    trackIndex: number,
    durationBeats: number,
    prng: ReturnType<typeof mulberry32>
): ScaleAutomationLanePlan {
    const isGain = prng.nextBool(0.6);
    const parameterId = isGain ? 'gain' : 'pan';
    const parameterName = isGain ? 'Volume' : 'Pan';
    const pointCount = prng.nextInt(3, 4);
    const points: ScaleAutomationPointPlan[] = [];

    for (let pointIdx = 0; pointIdx < pointCount; pointIdx += 1) {
        const beat = pointIdx === 0 ? 0 : roundMetric((pointIdx / (pointCount - 1)) * durationBeats);
        let value: number;
        if (isGain) {
            value = roundMetric(0.3 + prng.nextFloat() * 0.65);
        } else {
            value = roundMetric((prng.nextFloat() * 2 - 1) * 0.75);
        }
        points.push({
            id: `scale-auto-pt-${trackIndex + 1}-${pointIdx + 1}`,
            beat,
            value,
        });
    }

    return {
        id: `scale-auto-lane-${trackIndex + 1}`,
        parameterId,
        parameterName,
        points,
    };
}

export function createScaleProjectPlan({
    trackCount,
    seed = DEFAULT_SCALE_SEED,
    durationBeats = DEFAULT_DURATION_BEATS,
}: CreateScaleProjectPlanOptions): ScaleProjectPlan {
    if (!Number.isInteger(trackCount) || trackCount < 1) {
        throw new Error(`trackCount must be a positive integer, received ${String(trackCount)}`);
    }
    if (!Number.isFinite(durationBeats) || durationBeats <= 0) {
        throw new Error(`durationBeats must be positive and finite, received ${String(durationBeats)}`);
    }

    const prng = mulberry32(seed);
    const buses: ScaleBusPlan[] = [
        {
            id: 'scale-bus-reverb',
            name: 'Reverb Return',
            gain: 0.72,
            deviceTypes: ['dutch-oven', 'builtin-eq'],
        },
        {
            id: 'scale-bus-delay',
            name: 'Delay Return',
            gain: 0.68,
            deviceTypes: ['builtin-delay', 'builtin-filter'],
        },
    ];

    const tracks: ScaleTrackPlan[] = [];
    for (let index = 0; index < trackCount; index += 1) {
        const kind: 'audio' | 'midi' = index % 2 === 0 ? 'audio' : 'midi';
        const extraEffect = prng.nextBool(0.35) ? 1 : 0;
        let deviceTypes: string[];
        if (kind === 'audio') {
            deviceTypes = buildDistinctEffects(prng, 2 + extraEffect);
        } else {
            deviceTypes = [prng.pick(INSTRUMENT_DEVICE_POOL), ...buildDistinctEffects(prng, 1 + extraEffect)];
        }

        const primaryBus = prng.pick(buses);
        const sends: ScaleSendPlan[] = [
            {
                busId: primaryBus.id,
                level: roundMetric(0.14 + prng.nextFloat() * 0.42),
                preFader: prng.nextBool(0.25),
            },
        ];
        if (prng.nextBool(0.25)) {
            const secondaryBus = buses.find((candidate) => candidate.id !== primaryBus.id);
            if (secondaryBus) {
                sends.push({
                    busId: secondaryBus.id,
                    level: roundMetric(0.08 + prng.nextFloat() * 0.25),
                    preFader: false,
                });
            }
        }

        const trackNumber = index + 1;
        tracks.push({
            id: `scale-track-${String(trackNumber).padStart(4, '0')}`,
            name: `${kind === 'audio' ? 'Audio' : 'Synth'} ${trackNumber}`,
            kind,
            gain: roundMetric(0.4 + prng.nextFloat() * 0.55),
            pan: roundMetric((prng.nextFloat() * 2 - 1) * 0.75, 4),
            deviceTypes,
            sends,
            clips: buildClipsForTrack(index, kind, durationBeats, prng),
            automationLanes: [buildAutomationLane(index, durationBeats, prng)],
        });
    }

    return {
        seed,
        trackCount,
        durationBeats,
        tempoBpm: 120,
        sampleRate: 48_000,
        buses,
        tracks,
    };
}
