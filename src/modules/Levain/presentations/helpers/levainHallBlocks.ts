import { formatMidiNoteName } from '#/utils/noteNames';

import {
    ARTICULATION_ID_BY_TYPE,
    isArticulationType,
    type ArticulationEntry,
    type ArticulationType,
} from '../../models/LevainPatch';

import type { LevainBankRecording, LevainBankSummary } from '../../models/LevainBankSummary';

/** The note velocity whose pair of dynamic layers is pictured: the engine blends by the velocity played. */
const PICTURED_VELOCITY = 100;

/** Words for a loudness layer, soft to loud, by how many layers the articulation has. */
const LOUDNESS_WORDS: Record<number, readonly string[]> = {
    2: ['soft', 'loud'],
    3: ['soft', 'medium', 'loud'],
    4: ['soft', 'medium soft', 'medium loud', 'loud'],
};

export type LevainHallSeatSpec = {
    id: string;
    loKey: number;
    hiKey: number;
    /** Share of full light at this Dynamics value, 0 to 1. */
    gain: number;
    label: string;
};

/** Recordings that share a loudness layer and a take: one arc of the hall. */
export type LevainHallRowSpec = {
    layer: number;
    seats: LevainHallSeatSpec[];
};

export type LevainHallBlockSpec = {
    type: ArticulationType;
    name: string;
    chosen: boolean;
    layerCount: number;
    /** The most takes any one layer alternates between. */
    takeCount: number;
    recordingCount: number;
    /** Front to back: soft layers before loud ones, takes of one layer side by side. */
    rows: LevainHallRowSpec[];
};

export type LevainHallChoice = {
    name: string;
    /** How many of the bank's recordings sound, or which recordings stand in for the chosen articulation's. */
    detail: string;
};

export type LevainHallBlocksInput = {
    bank: LevainBankSummary;
    articulations: readonly ArticulationEntry[];
    currentArticulation: ArticulationType;
    dynamics: number;
};

type NamedArticulation = { type: ArticulationType; name: string };
type LightWeights = { soft: number; loud: number };

// The patch's own order and names, then any recorded articulation the patch does not list.
function recordedArticulations(
    bank: LevainBankSummary,
    articulations: readonly ArticulationEntry[]
): NamedArticulation[] {
    const known = Object.keys(ARTICULATION_ID_BY_TYPE).filter(isArticulationType);
    const listed = new Set(articulations.map((entry) => entry.type));
    const unlisted = known.filter((type) => !listed.has(type)).map((type) => ({ type, name: type }));
    const recorded = new Set(bank.recordings.map((recording) => recording.articulationId));

    return [...articulations, ...unlisted].filter(({ type }) => recorded.has(ARTICULATION_ID_BY_TYPE[type]));
}

// The engine's equal-power crossfade of two layers, on its S-curved CC 1.
export function crossfadeWeights(dynamics: number): LightWeights {
    const shaped = dynamics * dynamics * (3 - 2 * dynamics);
    return { soft: Math.cos((shaped * Math.PI) / 2), loud: Math.sin((shaped * Math.PI) / 2) };
}

function layersSoftToLoud(recordings: readonly LevainBankRecording[]): LevainBankRecording[] {
    const byLoVel = new Map(recordings.map((recording) => [recording.loVel, recording]));
    return [...byLoVel.values()].sort((left, right) => left.loVel - right.loVel);
}

// A note blends the layer its velocity picks with the next louder one, or the next softer one at the top.
// The engine alternates takes only in the picked layer; the partner always plays its first recording covering the key.
function crossfadeGain(
    recording: LevainBankRecording,
    peers: readonly LevainBankRecording[],
    weights: LightWeights
): number {
    const covering = layersSoftToLoud(
        peers.filter((peer) => peer.loKey <= recording.loKey && recording.loKey <= peer.hiKey)
    );
    if (covering.length < 2) {
        return 1;
    }

    const primary = covering.find((layer) => layer.loVel <= PICTURED_VELOCITY && PICTURED_VELOCITY <= layer.hiVel);
    if (!primary) {
        // No layer holds this velocity, so the loudest one is borrowed whole.
        return Number(recording.loVel === covering.at(-1)?.loVel);
    }

    const louder = covering.find((layer) => layer.hiVel > primary.hiVel);
    const partner = louder ?? covering.findLast((layer) => layer.hiVel < primary.hiVel);
    if (!partner) {
        return 1;
    }
    const pickedWeight = louder ? weights.soft : weights.loud;
    const partnerWeight = louder ? weights.loud : weights.soft;
    if (recording.loVel === primary.loVel) {
        return pickedWeight;
    }
    if (recording.loVel !== partner.loVel) {
        return 0;
    }

    const firstPlayed = peers.find(
        (peer) => peer.loVel === partner.loVel && peer.loKey <= recording.loKey && recording.loKey <= peer.hiKey
    );
    return firstPlayed === recording ? partnerWeight : 0;
}

export function keyName(key: number): string {
    return (formatMidiNoteName(key) ?? String(key)).replace('#', '♯');
}

function keyRange({ loKey, hiKey }: LevainBankRecording): string {
    if (loKey === hiKey) {
        return keyName(loKey);
    }
    return `${keyName(loKey)} to ${keyName(hiKey)}`;
}

function seatLabel(
    name: string,
    recording: LevainBankRecording,
    peers: readonly LevainBankRecording[],
    loudness: string | undefined
): string {
    const alternates = peers.filter((peer) => peer.loVel === recording.loVel && peer.loKey === recording.loKey);
    const takes = alternates.map((peer) => peer.take).sort((left, right) => left - right);
    const parts = [name, keyRange(recording)];
    if (loudness) {
        parts.push(loudness);
    }
    if (takes.length > 1) {
        parts.push(`take ${takes.indexOf(recording.take) + 1} of ${takes.length}`);
    }
    return parts.join(', ');
}

function blockRows(
    name: string,
    recordings: readonly LevainBankRecording[],
    weights: LightWeights
): LevainHallRowSpec[] {
    const layers = layersSoftToLoud(recordings);
    const rows: LevainHallRowSpec[] = [];
    for (const [layer, { loVel }] of layers.entries()) {
        const inLayer = recordings.filter((recording) => recording.loVel === loVel);
        const loudness = LOUDNESS_WORDS[layers.length]?.[layer];
        const takes = [...new Set(inLayer.map((recording) => recording.take))].sort((left, right) => left - right);
        for (const take of takes) {
            const seats = inLayer
                .filter((recording) => recording.take === take)
                .map((recording) => ({
                    id: `${recording.articulationId}:${loVel}:${take}:${recording.loKey}`,
                    loKey: recording.loKey,
                    hiKey: recording.hiKey,
                    gain: crossfadeGain(recording, recordings, weights),
                    label: seatLabel(name, recording, recordings, loudness),
                }));
            rows.push({ layer, seats });
        }
    }
    return rows;
}

/**
 * The hall's blocks, front to back. The lit block is what the engine sounds: the chosen articulation, or the
 * sustain recordings when the bank has none of the chosen one.
 */
export function buildLevainHallBlocks({ bank, articulations, currentArticulation, dynamics }: LevainHallBlocksInput): {
    blocks: LevainHallBlockSpec[];
    choice: LevainHallChoice;
} {
    const recorded = recordedArticulations(bank, articulations);
    const chosen =
        recorded.find(({ type }) => type === currentArticulation) ?? recorded.find(({ type }) => type === 'sustain');
    const weights = crossfadeWeights(dynamics);

    const blocks = recorded.map(({ type, name }) => {
        const recordings = bank.recordings.filter(
            (recording) => recording.articulationId === ARTICULATION_ID_BY_TYPE[type]
        );
        const rows = blockRows(name, recordings, weights);
        const takesByLayer = rows.map((row) => rows.filter((peer) => peer.layer === row.layer).length);
        return {
            type,
            name,
            chosen: type === chosen?.type,
            layerCount: layersSoftToLoud(recordings).length,
            takeCount: Math.max(...takesByLayer),
            recordingCount: recordings.length,
            rows,
        };
    });

    const current = articulations.find(({ type }) => type === currentArticulation);
    const sounding = blocks.find((block) => block.chosen);
    let detail = `${sounding?.recordingCount ?? 0} of ${bank.recordings.length} recordings`;
    if (sounding && sounding.type !== currentArticulation) {
        detail = `Plays the ${sounding.name} recordings`;
    }

    return { blocks, choice: { name: current?.name ?? currentArticulation, detail } };
}
