export type MidiInputInfo = {
    id: string;
    name: string;
    manufacturer: string;
};

/**
 * The only two fields this module ever reads off an inbound MIDI message.
 *
 * Web MIDI delivers a real `MIDIMessageEvent`, which satisfies this shape; the
 * native bridge has no DOM event to deliver and used to fabricate one with a
 * cast, producing an object that claimed `target`, `currentTarget`,
 * `preventDefault` and the rest while carrying none of them (issue #1837 F8).
 * Naming what is actually consumed lets both sources be honest.
 */
export type WebMidiInputMessage = {
    data: Uint8Array | null;
    /**
     * DOMHighResTimeStamp on the `performance.now()` origin. `undefined` when
     * the source has no usable arrival time — the native bridge can fail to
     * map midir's stamp, and a message with no arrival time must still be
     * delivered.
     */
    timeStamp: number | undefined;
};

export type MidiLearnState = {
    active: boolean;
    callback: ((cc: number, channel: number) => void) | null;
};

export type WebMidiState = {
    isSupported: boolean;
    inputs: MidiInputInfo[];
    selectedInputId: string | null;
    /** Retryable native/Web enumeration failure; null when listing succeeded. */
    enumerationError: string | null;
    /** True when `enumerationError` is the user or site settings refusing MIDI access; refreshing cannot fix it. */
    accessDenied: boolean;
    /** True once an enumeration completed successfully, including one that found no devices. */
    enumerationCompleted: boolean;
};

export type WebMidiNoteKey = `${number}:${number}`;

export function createWebMidiNoteKey(channel: number, note: number): WebMidiNoteKey {
    return `${channel}:${note}`;
}

/** The registry identity of one voice Yeast generated from a held key. */
export type YeastGeneratedVoice = Readonly<{
    channel: number;
    noteInstanceId: string;
    pitch: number;
}>;

export type ToasterNoteRoute = {
    deviceId: string;
    pad: number;
};

/** One expression change of a held note, `offsetSeconds` after its note-on. */
export type HeldNoteExpressionPoint = {
    offsetSeconds: number;
    value: number;
    /** Bend range in force at this point; only present on pitch-bend trails. */
    bendRangeSemitones?: number;
};

/**
 * One dimension's changes after note-on while the note is held. `initial` is
 * the value that was in effect at note-on (undefined when none was), captured
 * because the live scalar on the active note moves with every change.
 */
export type HeldNoteExpressionTrail = {
    initial: number | undefined;
    initialBendRangeSemitones?: number;
    points: HeldNoteExpressionPoint[];
};

export type HeldNoteExpressionTrails = {
    pressure?: HeldNoteExpressionTrail;
    slide?: HeldNoteExpressionTrail;
    pitchBend?: HeldNoteExpressionTrail;
};

export type ActiveNoteData = {
    startTime: number;
    startBeat: number;
    channel: number;
    note: number;
    /** Played note-on velocity, captured so recording preserves dynamics (M-143). */
    velocity?: number;
    /** Track that originated the note; selection changes must not retarget release. */
    trackId: string;
    /** Provisional recording owner at onset; a later recording must not seal this held key. */
    recordingClipId?: string;
    /** Owner-bound onset admission, retained through queued and worker work. */
    recordingAdmissionId?: string;
    /** This onset sounded live outside its owning punch and cannot enter legacy recording later. */
    recordingExcluded?: boolean;
    /** Scheduler pass traversed at onset, captured with the admitted beat before queued work. */
    recordingPassIndex?: number;
    /** Instrument owner resolved at note-on; source-track changes must not retarget release. */
    instrumentTrackId: string;
    /** Toaster child pad resolved at note-on, preserved for release tails. */
    toasterChildPad?: number | null;
    /** Source-owned voice identity for destinations whose voices are not addressed by MIDI channel alone. */
    voiceId?: number;
    /** Voice identity sent to a native built-in sink; absent for hosts that take the MIDI channel. */
    nativeVoiceId?: number;
    /** Stable runtime identity carried through the Yeast note-on/note-off pair. */
    noteInstanceId?: string;
    /**
     * The Yeast device the note-on was sent through. The key-up sends its
     * release through the same device, and when the chain no longer holds it,
     * releases every voice the note-on started directly.
     */
    yeastDeviceId?: string;
    /**
     * Set once the chain no longer holds `yeastDeviceId`, or the routed source
     * became muted or disabled: the note's idle pump voices nothing from then
     * on, even if the Yeast or source comes back, because no audible session
     * drives this note any more.
     */
    yeastSessionEnded?: boolean;
    /** Release closures bound to the exact controls that voiced transformed pitches. */
    yeastVoiceReleases?: Map<number, (sampleFrame?: number, releaseVelocity?: number) => void>;
    /**
     * Generated voices the note-on started, which live in the shared Yeast
     * release registry rather than in `yeastVoiceReleases`.
     */
    yeastGeneratedVoices?: YeastGeneratedVoice[];
    pressure?: number;
    slide?: number;
    pitchBend?: number;
    /**
     * Semitone range the captured `pitchBend` was performed against (audit
     * MD-8), so recording can persist the depth the player actually heard
     * instead of leaving playback to guess.
     */
    pitchBendRangeSemitones?: number;
    /**
     * Live channel or master-wheel pitch bend currently sounding on this note,
     * when a channel bend holds the voice rather than the note's own MPE bend.
     * Kept separate from `pitchBend` so channel bends are not recorded as
     * per-note data while later pressure or slide updates preserve the bend.
     */
    channelPitchBend?: {
        pitchBend: number;
        bendRangeSemitones: number;
    };
    /** MPE expression changes after note-on, recorded as a curve at note-off. */
    expressionTrails?: HeldNoteExpressionTrails;
    osc?: OscillatorNode & { _env?: GainNode };
    monitoredSynthVoice?: {
        retire: (audioTime: number) => boolean;
        setPitchBend: (cents: number, audioTime: number) => void;
    };
    /** When the note was sent to a Fermenter instance, stores the device ID for noteOff routing */
    fermenterDeviceId?: string;
    /** Exact Toaster device and child pad that accepted the note. */
    toasterRoute?: ToasterNoteRoute;
    /** When the note was sent to a Grand Boule instance, stores the device ID for noteOff routing */
    grandBouleDeviceId?: string;
    /** When the note was sent to a Levain instance, stores the device ID for noteOff routing */
    levainDeviceId?: string;
    /** When the note was sent to a Crumbs instance, stores the device ID for noteOff routing */
    crumbsDeviceId?: string;
    /** The device a native session voiced this note on, so the release goes to the same body. */
    nativeDeviceId?: string;
    /**
     * Release closure the Faust pro-synth note-on created (`startFaustNote`).
     * It is bound to the same device instance, so note-off and panic gate the
     * voice they started (issue #3726).
     */
    faustRelease?: () => void;
};

// MIDI message constants
export const MIDI_NOTE_ON = 0x90;
export const MIDI_NOTE_OFF = 0x80;
export const MIDI_CC = 0xb0;
export const MIDI_PITCH_BEND = 0xe0;
export const MIDI_CHANNEL_PRESSURE = 0xd0;
export const MPE_SLIDE_CC = 74;
