import { ACTIVE_TOASTER_PADS, BEATS_PER_BAR, SECTION } from './amberCrumbConstants';
import { amberCrumbMidi } from './amberCrumbMidiHelpers';

import type { Track } from '#/modules/Arrangement/stores';
import type { MidiNote } from '../../../models/DemoProjectTypes';
import type { NotesByClipId } from './amberCrumbMidiHelpers';
import type { AmberCrumbTracks } from './createAmberCrumbTracks';

const REPRISE_RIM_LEAD_IN = SECTION.fadeOutro - BEATS_PER_BAR;
const WARM_FADE_RIM_END = SECTION.end - BEATS_PER_BAR * 2;

const CLOSED_HAT_BARS = [
    [0, 0.5, 0.75, 1, 1.5, 2, 2.5, 2.75, 3, 3.5],
    [0, 0.5, 1, 1.25, 1.5, 2, 2.5, 3, 3.5],
    [0, 0.5, 0.75, 1, 2, 2.5, 2.75, 3, 3.5],
    [0, 0.5, 1, 1.5, 2, 2.5, 3],
] as const;

function drumPitch(padIndex: number): number {
    return 36 + padIndex;
}

function padTrack(tracks: AmberCrumbTracks, padIndex: number): Track {
    const pad = tracks.toasterPads.find((entry) => entry.padIndex === padIndex);
    if (pad === undefined) {
        throw new Error(`Amber Crumb is missing Toaster pad ${padIndex}`);
    }
    return pad.track;
}

function hatVelocity(step: number, barIndex: number): number {
    if (step % 1 === 0) {
        return 66 + (barIndex % 3) * 4;
    }
    if (step % 1 === 0.5) {
        return 50 + (barIndex % 3) * 4;
    }
    return 42 + (barIndex % 2) * 4;
}

function shakerVelocity(step: number, barIndex: number): number {
    if (step % 1 === 0) {
        return 40 + (barIndex % 4) * 2;
    }
    if (step % 1 === 0.5) {
        return 34 + (barIndex % 3) * 2;
    }
    return 28 + (barIndex % 3) * 2;
}

function kickBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.kick);
    if (barIndex % 4 === 3) {
        return [
            amberCrumbMidi.hit({ pitch, beat: relativeStart, duration: 0.22, velocity: 112 }),
            amberCrumbMidi.hit({ pitch, beat: relativeStart + 0.75, duration: 0.14, velocity: 72 }),
            amberCrumbMidi.hit({ pitch, beat: relativeStart + 2.5, duration: 0.18, velocity: 96 }),
            amberCrumbMidi.hit({ pitch, beat: relativeStart + 3.5, duration: 0.16, velocity: 102 }),
        ];
    }
    return [
        amberCrumbMidi.hit({ pitch, beat: relativeStart, duration: 0.22, velocity: 108 }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 1.75, duration: 0.16, velocity: 86 }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 2.5, duration: 0.2, velocity: 98 }),
    ];
}

function snareBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.snare);
    return [
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 1, duration: 0.2, velocity: 92 + (barIndex % 4) * 2 }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 3, duration: 0.2, velocity: 94 + (barIndex % 4) * 2 }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 1.75, duration: 0.08, velocity: 32 + (barIndex % 4) * 3 }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 3.75, duration: 0.08, velocity: 34 + (barIndex % 4) * 3 }),
    ];
}

function closedHatBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.closedHat);
    const steps = amberCrumbMidi.entryAt({
        values: CLOSED_HAT_BARS,
        index: barIndex % CLOSED_HAT_BARS.length,
        label: 'closed hat bar',
    });
    return steps.map((step) =>
        amberCrumbMidi.hit({ pitch, beat: relativeStart + step, duration: 0.08, velocity: hatVelocity(step, barIndex) })
    );
}

function sparseHatBar(relativeStart: number, barIndex: number): MidiNote[] {
    if (barIndex < 4) {
        return [];
    }
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.closedHat);
    return [0.5, 1.5, 2.5, 3.5].map((step) =>
        amberCrumbMidi.hit({ pitch, beat: relativeStart + step, duration: 0.1, velocity: 46 + (barIndex % 2) * 8 })
    );
}

function openHatBar(relativeStart: number, barIndex: number): MidiNote[] {
    if (barIndex % 2 !== 1) {
        return [];
    }
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.openHat);
    return [
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 3.5, duration: 0.28, velocity: 58 + (barIndex % 3) * 5 }),
    ];
}

function rimBar(relativeStart: number, velocity: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.rim);
    return [
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 1, duration: 0.16, velocity }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 3, duration: 0.16, velocity }),
    ];
}

function lateRimVelocity(absoluteStart: number): number {
    const cycle = Math.floor(absoluteStart / BEATS_PER_BAR) % 4;
    return cycle === 3 ? 56 : 42 + cycle * 4;
}

function shakerBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.shaker);
    const notes: MidiNote[] = [];
    for (let stepIndex = 0; stepIndex < 16; stepIndex += 1) {
        const step = stepIndex / 4;
        notes.push(
            amberCrumbMidi.hit({
                pitch,
                beat: relativeStart + step,
                duration: 0.07,
                velocity: shakerVelocity(step, barIndex),
            })
        );
    }
    return notes;
}

function tomFill(relativeStart: number, barIndex: number): MidiNote[] {
    if (barIndex % 8 !== 7) {
        return [];
    }
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.lowTom);
    return [
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 2.5, duration: 0.2, velocity: 58 }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 3.25, duration: 0.16, velocity: 66 }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 3.75, duration: 0.12, velocity: 74 }),
    ];
}

function clapBar(relativeStart: number, barIndex: number): MidiNote[] {
    const pitch = drumPitch(ACTIVE_TOASTER_PADS.clap);
    const accent = 62 + (barIndex % 4) * 4;
    if (barIndex % 2 === 0) {
        return [
            amberCrumbMidi.hit({ pitch, beat: relativeStart + 2.75, duration: 0.12, velocity: accent - 10 }),
            amberCrumbMidi.hit({ pitch, beat: relativeStart + 3, duration: 0.16, velocity: accent }),
        ];
    }
    return [
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 1, duration: 0.16, velocity: accent }),
        amberCrumbMidi.hit({ pitch, beat: relativeStart + 3, duration: 0.16, velocity: accent + 4 }),
    ];
}

function addKickAndSnare(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const kick = padTrack(tracks, ACTIVE_TOASTER_PADS.kick);
    amberCrumbMidi.addGroove(kick, notesByClipId, (barIndex, relativeStart) => kickBar(relativeStart, barIndex));
    amberCrumbMidi.addBarSection({
        track: kick,
        name: 'Tape Drop',
        span: { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        notesByClipId,
        writeBar: (_barIndex, relativeStart) => [
            amberCrumbMidi.hit({
                pitch: drumPitch(ACTIVE_TOASTER_PADS.kick),
                beat: relativeStart,
                duration: 0.24,
                velocity: 104,
            }),
        ],
    });
    amberCrumbMidi.addGroove(padTrack(tracks, ACTIVE_TOASTER_PADS.snare), notesByClipId, (barIndex, relativeStart) =>
        snareBar(relativeStart, barIndex)
    );
}

function addHatsAndClap(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const closedHat = padTrack(tracks, ACTIVE_TOASTER_PADS.closedHat);
    amberCrumbMidi.addGroove(closedHat, notesByClipId, (barIndex, relativeStart) =>
        closedHatBar(relativeStart, barIndex)
    );
    amberCrumbMidi.addBarSection({
        track: closedHat,
        name: 'Tape Drop',
        span: { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        notesByClipId,
        writeBar: (barIndex, relativeStart) => sparseHatBar(relativeStart, barIndex),
    });
    amberCrumbMidi.addGroove(padTrack(tracks, ACTIVE_TOASTER_PADS.openHat), notesByClipId, (barIndex, relativeStart) =>
        openHatBar(relativeStart, barIndex)
    );
    amberCrumbMidi.addGroove(
        padTrack(tracks, ACTIVE_TOASTER_PADS.clap),
        notesByClipId,
        (barIndex, relativeStart) => clapBar(relativeStart, barIndex),
        [
            { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
            { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
        ]
    );
}

function addRimClips(rim: Track, notesByClipId: NotesByClipId): void {
    amberCrumbMidi.addBarSection({
        track: rim,
        name: 'Rain on Glass',
        span: { startBeat: SECTION.rainIntro, endBeat: SECTION.pocketA },
        notesByClipId,
        writeBar: (_barIndex, relativeStart, absoluteStart) => {
            if (absoluteStart < 12) {
                return [];
            }
            return rimBar(relativeStart, 52 + (Math.floor(absoluteStart / 4) % 3) * 5);
        },
    });
    amberCrumbMidi.addBarSection({
        track: rim,
        name: 'Tape Drop',
        span: { startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        notesByClipId,
        writeBar: (barIndex, relativeStart) => rimBar(relativeStart, 60 + (barIndex % 3) * 4),
    });
    amberCrumbMidi.addBarSection({
        track: rim,
        name: 'Late Night Reprise',
        span: { startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
        notesByClipId,
        writeBar: (_barIndex, relativeStart, absoluteStart) => {
            if (absoluteStart < REPRISE_RIM_LEAD_IN) {
                return [];
            }
            return rimBar(relativeStart, lateRimVelocity(absoluteStart));
        },
    });
    amberCrumbMidi.addBarSection({
        track: rim,
        name: 'Warm Fade',
        span: { startBeat: SECTION.fadeOutro, endBeat: SECTION.end },
        notesByClipId,
        writeBar: (_barIndex, relativeStart, absoluteStart) => {
            if (absoluteStart >= WARM_FADE_RIM_END) {
                return [];
            }
            return rimBar(relativeStart, lateRimVelocity(absoluteStart));
        },
    });
}

function addShakerClips(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    const shaker = padTrack(tracks, ACTIVE_TOASTER_PADS.shaker);
    amberCrumbMidi.addBarSection({
        track: shaker,
        name: 'Rain on Glass',
        span: { startBeat: SECTION.rainIntro, endBeat: SECTION.pocketA },
        notesByClipId,
        writeBar: (barIndex, relativeStart, absoluteStart) =>
            absoluteStart < 12 ? [] : shakerBar(relativeStart, barIndex),
    });
    amberCrumbMidi.addGroove(shaker, notesByClipId, (barIndex, relativeStart) => shakerBar(relativeStart, barIndex), [
        { name: 'Amber Hook', startBeat: SECTION.lanternHook, endBeat: SECTION.tapeBreak },
        { name: 'Tape Drop', startBeat: SECTION.tapeBreak, endBeat: SECTION.finalPocket },
        { name: 'Late Night Reprise', startBeat: SECTION.finalPocket, endBeat: SECTION.fadeOutro },
    ]);
}

function addRimShakerAndTom(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addRimClips(padTrack(tracks, ACTIVE_TOASTER_PADS.rim), notesByClipId);
    addShakerClips(tracks, notesByClipId);
    amberCrumbMidi.addGroove(padTrack(tracks, ACTIVE_TOASTER_PADS.lowTom), notesByClipId, (barIndex, relativeStart) =>
        tomFill(relativeStart, barIndex)
    );
}

export function addDrumMidi(tracks: AmberCrumbTracks, notesByClipId: NotesByClipId): void {
    addKickAndSnare(tracks, notesByClipId);
    addHatsAndClap(tracks, notesByClipId);
    addRimShakerAndTom(tracks, notesByClipId);
}
