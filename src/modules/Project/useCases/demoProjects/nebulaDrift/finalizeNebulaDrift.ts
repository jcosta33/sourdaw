import { restoreMarkerSnapshot } from '#/modules/Arrangement/useCases';
import { addChordEvent, replaceChordTrackState } from '#/modules/MIDI/useCases';
import { addSidechainRoute } from '#/modules/Routing/useCases';
import { timeSignatureMapStore } from '#/modules/Transport/stores';
import {
    addTimeSignatureChange,
    replaceTimeSignatureMap,
    restoreTimelineMapSnapshot,
} from '#/modules/Transport/useCases';

import { bpm, S, TB } from './nebulaDriftConstants';

import type { NebulaDriftTracks } from './createNebulaDriftTracks';

type ChordQual = 'min9' | 'maj7' | 'min7' | '7';

const CHORD_PROGRESSION: Array<[number, ChordQual]> = [
    [9, 'min9'], // Am9
    [0, 'maj7'], // Cmaj9 approx (maj9 not in CHORD_TYPES)
    [4, 'min7'], // Em7
    [2, 'min9'], // Dm9
    [5, 'maj7'], // Fmaj7
    [7, '7'], // G7
    [9, 'min9'], // Am9
    [10, 'maj7'], // Bbmaj7
];

function restoreNebulaDriftMarkers(): void {
    restoreMarkerSnapshot({
        markers: [
            { id: crypto.randomUUID(), beat: 0, name: 'Horizon', color: 'oklch(0.38 0.08 260)' },
            { id: crypto.randomUUID(), beat: S.build1, name: 'Tide In', color: 'oklch(0.40 0.07 200)' },
            { id: crypto.randomUUID(), beat: S.peak - 16, name: 'Ridge', color: 'oklch(0.39 0.09 45)' },
            { id: crypto.randomUUID(), beat: S.peak, name: 'Summit', color: 'oklch(0.38 0.09 20)' },
            { id: crypto.randomUUID(), beat: S.breakdown, name: 'Fog', color: 'oklch(0.40 0.07 300)' },
            { id: crypto.randomUUID(), beat: S.final, name: 'Return', color: 'oklch(0.38 0.08 120)' },
            { id: crypto.randomUUID(), beat: TB - 12, name: 'Silence', color: 'oklch(0.38 0.08 270)' },
        ],
        sections: [
            {
                id: crypto.randomUUID(),
                startBeat: S.intro,
                endBeat: S.build1,
                name: 'Intro Drift',
                color: 'oklch(0.38 0.08 260)',
            },
            {
                id: crypto.randomUUID(),
                startBeat: S.build1,
                endBeat: S.peak,
                name: 'Currents',
                color: 'oklch(0.40 0.07 200)',
            },
            {
                id: crypto.randomUUID(),
                startBeat: S.peak,
                endBeat: S.breakdown,
                name: 'Ridge Line',
                color: 'oklch(0.39 0.09 45)',
            },
            {
                id: crypto.randomUUID(),
                startBeat: S.breakdown,
                endBeat: S.final,
                name: 'Fog Bank',
                color: 'oklch(0.40 0.07 300)',
            },
            {
                id: crypto.randomUUID(),
                startBeat: S.final,
                endBeat: TB,
                name: 'Afterglow',
                color: 'oklch(0.38 0.08 270)',
            },
        ],
    });
}

function restoreNebulaDriftTimeSignature(): void {
    // ── Time signature: brief 6/8 excursion at Peak, back to 4/4 ──────────
    replaceTimeSignatureMap({ changes: [] });
    addTimeSignatureChange(0, 4, 4);
    addTimeSignatureChange(S.peak, 6, 8);
    addTimeSignatureChange(S.peak + 12, 4, 4);
}

function restoreNebulaDriftTempo(): void {
    // Restore the demo's target clock without creating user edit history.
    restoreTimelineMapSnapshot({
        tempoMap: {
            changes: [
                { id: crypto.randomUUID(), beat: 0, tempo: bpm, curve: 'instant' },
                { id: crypto.randomUUID(), beat: S.peak, tempo: 78, curve: 'linear' },
                { id: crypto.randomUUID(), beat: S.breakdown, tempo: bpm, curve: 'linear' },
            ],
        },
        timeSignatureMap: timeSignatureMapStore.value,
    });
}

function chordAt(index: number): readonly [number, ChordQual] {
    const chord = CHORD_PROGRESSION[index % CHORD_PROGRESSION.length];
    if (chord === undefined) {
        throw new Error('Nebula Drift chord progression is empty.');
    }
    return chord;
}

function restoreNebulaDriftChords(): void {
    // ── Chord track — 8-chord progression matching Warm Halo voicings ────
    //   Am9 | Cmaj9 | Em7 | Dm9 | Fmaj7 | G7 | Am9 | Bbmaj7
    //   (Cmaj9 and Am9 use available CHORD_TYPES keys; 'maj7' + 'min9' are the
    //   closest approximations in the type set.)
    replaceChordTrackState({ enabled: true, events: [] });
    const chordDur = 32;
    for (let i = 0; i * chordDur < TB; i++) {
        const [root, quality] = chordAt(i);
        addChordEvent(i * chordDur, root, quality, chordDur);
    }
}

function restoreNebulaDriftSidechain(nebula: NebulaDriftTracks): void {
    // ── Sidechain route: Toaster Pad 0 (kick) → Rye Reese's sidechain comp ─
    const reeseSidechainDev = nebula.tBassGroove.devices.find((d) => d.type === 'builtin-sidechain-compressor');
    if (reeseSidechainDev === undefined) {
        return;
    }
    const kickPad = nebula.toasterPadTracks[0];
    if (kickPad === undefined) {
        throw new Error('Nebula Drift Toaster pad 0 is missing for the Rye Reese sidechain route.');
    }
    addSidechainRoute(kickPad.id, nebula.tBassGroove.id, reeseSidechainDev.id, 'sc-comp-threshold');
}

export function finalizeNebulaDrift(nebula: NebulaDriftTracks): void {
    restoreNebulaDriftMarkers();
    restoreNebulaDriftTimeSignature();
    restoreNebulaDriftTempo();
    restoreNebulaDriftChords();
    restoreNebulaDriftSidechain(nebula);
}
