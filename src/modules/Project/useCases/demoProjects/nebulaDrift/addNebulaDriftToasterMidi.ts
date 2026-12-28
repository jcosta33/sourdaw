import { createMidiClip } from '../demoUtils/createMidiClip';
import { note } from '../demoUtils/note';

import { S, TB } from './nebulaDriftConstants';

import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { NebulaDriftClip } from './createNebulaDriftClips';
import type { NebulaDriftTracks } from './createNebulaDriftTracks';

const TOASTER_SEG_LABELS = ['Intro', 'Build', 'Peak', 'Break', 'Outro'] as const;
const TOASTER_SEG_RANGES: readonly (readonly [number, number])[] = [
    [0, S.build1],
    [S.build1, S.peak],
    [S.peak, S.breakdown],
    [S.breakdown, S.final],
    [S.final, TB],
];

type ToasterSession = {
    padSegNotes: MidiNote[][][];
    pushToast: (pad: number, absBeat: number, velocity: number, duration?: number) => void;
};

export type NebulaDriftToasterMidi = {
    clips: NebulaDriftClip[][];
    notesByClipId: Record<string, MidiNote[]>;
};

function toasterSegmentIndex(absBeat: number): number {
    if (absBeat < S.build1) {
        return 0;
    }
    if (absBeat < S.peak) {
        return 1;
    }
    if (absBeat < S.breakdown) {
        return 2;
    }
    if (absBeat < S.final) {
        return 3;
    }
    return 4;
}

function createToasterSession(): ToasterSession {
    const padSegNotes: MidiNote[][][] = Array.from({ length: 16 }, () =>
        TOASTER_SEG_RANGES.map(() => [] as MidiNote[])
    );
    function pushToast(pad: number, absBeat: number, vel: number, dur = 0.12): void {
        const si = toasterSegmentIndex(absBeat);
        const range = TOASTER_SEG_RANGES[si];
        const padNotes = padSegNotes[pad]?.[si];
        if (range === undefined || padNotes === undefined) {
            throw new Error(`Nebula Drift Toaster pad ${pad} is missing its segment ${si} range or note slot.`);
        }
        const [segStart, segEnd] = range;
        if (absBeat < segStart || absBeat >= segEnd) {
            return;
        }
        const rel = absBeat - segStart;
        padNotes.push(note(36 + pad, rel, dur, vel));
    }
    return { padSegNotes, pushToast };
}

function addToasterIntroNotes(session: ToasterSession): void {
    // Intro — almost no drums, just occasional distant texture
    // Pad 5 = metallic shimmer, Pad 13 = subtle click
    for (let b = 24; b < S.build1; b += 18) {
        session.pushToast(5, b, 24 + (b % 5) * 2, 0.07); // very sparse metallic hits
    }
    for (let b = 45; b < S.build1; b += 24) {
        session.pushToast(13, b, 20, 0.05); // distant click
    }
    session.pushToast(10, 60, 22, 0.32); // single distant cymbal wash near end of intro
}

function addToasterThudNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const intense = b >= S.peak && b < S.breakdown;
        const sparse = b >= S.breakdown && b < S.final;
        // Deep thud — very sparse, like a distant heartbeat (not a kick pattern)
        if (b % 16 === 0 && (!sparse || b % 32 === 0)) {
            session.pushToast(0, b + 0.1, intense ? 65 : 45, 0.18);
        }
    }
}

function addToasterShimmerNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const intense = b >= S.peak && b < S.breakdown;
        // Metallic shimmer — irregular placements
        if (b % 12 === 4 || (intense && b % 8 === 6)) {
            session.pushToast(5, b + 0.15, intense ? 38 : 28, 0.065);
        }
    }
}

function addToasterClickNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const intense = b >= S.peak && b < S.breakdown;
        const sparse = b >= S.breakdown && b < S.final;
        // Subtle clicking texture — very quiet, like distant rain
        if (intense && b % 4 === 2) {
            session.pushToast(11, b + 0.2, 30 + ((b >> 2) % 5) * 2, 0.04);
        } else if (!sparse && b % 8 === 2) {
            session.pushToast(11, b + 0.18, 22, 0.035);
        }
    }
}

function addToasterWashNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const intense = b >= S.peak && b < S.breakdown;
        // Cymbal wash — long, at section transitions and sparse moments
        if (b === S.peak || b === S.breakdown || b === S.final) {
            session.pushToast(10, b + 0.02, 55, 0.5); // section marker wash
        }
        if (intense && b % 32 === 16) {
            session.pushToast(10, b + 0.05, 35, 0.38); // periodic wash during peak
        }
    }
}

function addToasterSubNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const intense = b >= S.peak && b < S.breakdown;
        // Sub rumble — only at peak, very occasional
        if (intense && b % 24 === 0) {
            session.pushToast(8, b, 42, 0.22);
        }
    }
}

function addToasterSnapNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const intense = b >= S.peak && b < S.breakdown;
        const sparse = b >= S.breakdown && b < S.final;
        // Finger snap — scattered, human feel
        if (!sparse && b % 20 === 12) {
            session.pushToast(13, b + 0.25, intense ? 36 : 24, 0.06);
        }
    }
}

function addToasterPingNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const sparse = b >= S.breakdown && b < S.final;
        // Resonant ping — very rare, like sonar
        if (b % 40 === 20 && !sparse) {
            session.pushToast(6, b + 0.3, 32, 0.14);
        }
    }
}

function addToasterGhostNotes(session: ToasterSession): void {
    for (let b: number = S.build1; b < TB; b += 4) {
        const intense = b >= S.peak && b < S.breakdown;
        // Ghost percussion — barely audible textural layer
        if (intense && b % 6 === 3) {
            session.pushToast(14, b + 0.28, 22, 0.05);
        }
    }
}

function addToasterTextureNotes(session: ToasterSession): void {
    // Build through Final — ambient/textural percussion, NOT standard dance patterns.
    // Think: occasional distant thuds, metallic resonances, subtle clicking textures.
    // Pad 0 = deep thud (not kick), Pad 5 = metallic shimmer, Pad 8 = sub rumble
    // Pad 10 = cymbal wash, Pad 11 = tiny click, Pad 13 = finger snap
    addToasterThudNotes(session);
    addToasterShimmerNotes(session);
    addToasterClickNotes(session);
    addToasterWashNotes(session);
    addToasterSubNotes(session);
    addToasterSnapNotes(session);
    addToasterPingNotes(session);
    addToasterGhostNotes(session);
}

function addToasterPeakNotes(session: ToasterSession): void {
    // Peak drum groove — transform Toaster from texture to rhythm (beats 148–232).
    // Kick 4-on-floor, snare backbeat (2, 4), hat eighth shimmer.
    for (let b: number = S.peak; b < S.breakdown; b++) {
        session.pushToast(0, b, 92 + ((b & 3) === 0 ? 8 : 0), 0.18); // kick every beat, accent on downbeat
    }
    for (let b: number = S.peak + 1; b < S.breakdown; b += 2) {
        session.pushToast(1, b, 82 + ((b & 3) === 3 ? 6 : 0), 0.12); // snare on 2 and 4 (odd beats)
    }
    for (let b: number = S.peak; b < S.breakdown; b += 0.5) {
        const isOffbeat = (b * 2) % 2 === 1;
        session.pushToast(2, b, isOffbeat ? 46 : 58, 0.06); // eighth-note hat; offbeats quieter
    }
}

function sortToasterSegments(padSegNotes: MidiNote[][][]): void {
    for (const segments of padSegNotes) {
        for (const notes of segments) {
            notes.sort((alpha, b) => alpha.startBeat - b.startBeat);
        }
    }
}

function createToasterClips(nebula: NebulaDriftTracks, padSegNotes: MidiNote[][][]): NebulaDriftToasterMidi {
    const clips: NebulaDriftClip[][] = [];
    const notesByClipId: Record<string, MidiNote[]> = {};
    for (let padIdx = 0; padIdx < 16; padIdx++) {
        const time = nebula.toasterPadTracks[padIdx];
        const segments = padSegNotes[padIdx];
        if (time === undefined || segments === undefined) {
            throw new Error(`Nebula Drift Toaster pad ${padIdx} is missing its track or segment notes.`);
        }
        const list: NebulaDriftClip[] = [];
        for (let state = 0; state < TOASTER_SEG_RANGES.length; state++) {
            const arr = segments[state];
            const range = TOASTER_SEG_RANGES[state];
            const label = TOASTER_SEG_LABELS[state];
            if (arr === undefined || range === undefined || label === undefined) {
                throw new Error(
                    `Nebula Drift Toaster pad ${padIdx} segment ${state} is missing its notes, range, or label.`
                );
            }
            if (arr.length === 0) {
                continue;
            }
            const padName = nebula.toasterPadNames[padIdx] ?? `Pad ${padIdx + 1}`;
            const context = createMidiClip(time.id, `${padName} · ${label}`, range[0], range[1], time.color);
            list.push(context);
            notesByClipId[context.id] = arr;
        }
        clips.push(list);
    }
    return { clips, notesByClipId };
}

export function createNebulaDriftToasterMidi(nebula: NebulaDriftTracks): NebulaDriftToasterMidi {
    const session = createToasterSession();
    addToasterIntroNotes(session);
    addToasterTextureNotes(session);
    addToasterPeakNotes(session);
    sortToasterSegments(session.padSegNotes);
    return createToasterClips(nebula, session.padSegNotes);
}
