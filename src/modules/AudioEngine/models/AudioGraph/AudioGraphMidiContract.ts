import { type AudioGraphDeviceTarget } from './AudioGraphTargets';

/**
 * One note and the position on the backend's clock it sounds at.
 *
 * No block offset: the backend places the note inside whichever block renders
 * `time`, from `time` itself, so a producer stating an offset would be stating a
 * number the backend overwrites. A note therefore survives a locate and every
 * pass a loop makes over it, because it names a position in the arrangement
 * rather than a moment in a queue.
 */
export type AudioGraphMidiNoteEvent = Readonly<{
    /** Absolute position on the backend's clock. */
    time: number;
    note: number;
    velocity: number;
    /** `0` through `15`. */
    channel: number;
    isNoteOn: boolean;
    /**
     * The chance this note sounds, `0` through `1`. Absent means it always
     * plays, which is what a producer writing plain notes wants and what the
     * backend's live note path already answers.
     */
    probability?: number;
    clipIdHash?: number;
    eventIdHash?: number;
    absoluteOccurrenceIndex?: number;
    /**
     * The instrument's per-note articulation, as the DSP engine numbers it.
     *
     * Absent means the device sounds the note on the articulation it currently
     * stands on, which is what a note carrying none means on both carriers.
     * Only Levain reads it today — it is the one built-in with a per-note
     * articulation surface — and a note-off never carries it, because a release
     * addresses a key rather than selecting a sound.
     */
    articulationId?: number;
}>;

/**
 * A MIDI channel message a hosted instrument plays from the track's stored
 * MIDI, in the units the MIDI 1.0 wire carries it: a control change and
 * channel pressure as 7-bit values, a pitch bend as the unsigned 14-bit wheel
 * position with its centre on `8192`.
 */
export type AudioGraphMidiChannelMessage =
    | Readonly<{ kind: 'control-change'; controller: number; value: number }>
    | Readonly<{ kind: 'pitch-bend'; value: number }>
    | Readonly<{ kind: 'channel-pressure'; value: number }>;

/**
 * One channel message and the position on the backend's clock it plays at,
 * placed in a device's note store beside its notes so it reaches the
 * instrument on the frame it was written for. Like a note it names a
 * position, not a block offset.
 */
export type AudioGraphMidiChannelEvent = Readonly<{
    /** Absolute position on the backend's clock. */
    time: number;
    /** `0` through `15`. */
    channel: number;
    message: AudioGraphMidiChannelMessage;
}>;

/** What a `schedule-midi` writes into a note store: a note, or a channel message. */
export type AudioGraphScheduledMidiEvent = AudioGraphMidiNoteEvent | AudioGraphMidiChannelEvent;

/**
 * Write notes into the note store a device holds.
 *
 * A rewrite is an {@link AudioGraphClearMidiCommand} and this together, in one
 * {@link AudioGraphCommandBatch}: a batch is one visibility, so the clear
 * settles against the store the whole batch left and reads a note-off it
 * stripped as *moved* rather than deleted. Split across two batches the clear
 * lands first and releases a note the rewrite only meant to lengthen — which is
 * why this is a command in the batch rather than a call of its own.
 *
 * Visible together is not the same as succeeding together. A backend refuses a
 * device holding no note store, and a batch past what its store can hold,
 * while the clear stays applied either way.
 */
export type AudioGraphScheduleMidiCommand = Readonly<{
    kind: 'schedule-midi';
    target: AudioGraphDeviceTarget;
    /**
     * The project's probability seed — `midiStore`'s `probabilitySeed`, minted
     * once per project — which every carrier rolls a chance note with.
     *
     * A project value rather than a note's, so it is stated once for the whole
     * command. It is required rather than defaulted because the roll mixes it
     * first: a stand-in is itself a seed, and it would decide a chance note
     * differently from the live and offline Web Audio carriers, so one
     * arrangement would voice one way in the browser and another way through a
     * backend that supplied its own.
     */
    probabilitySeed: number;
    /** Ascending by time; a channel message rides only to a hosted instrument. */
    notes: readonly AudioGraphScheduledMidiEvent[];
}>;

/**
 * Play one note now on a device that sinks notes.
 *
 * The note is handed to the device at the head of the first block the backend
 * renders after this batch is applied, and it sounds whether or not the
 * transport is playing: a key struck on a keyboard names no timeline position,
 * so there is none for a stopped playhead to withhold it from. A note that
 * *does* have one travels as {@link AudioGraphScheduleMidiCommand} instead.
 *
 * A backend releases it on a stop or a locate exactly as it releases a stored
 * note, so a note whose note-off never arrives cannot hold an instrument down
 * for the rest of the session. A loop wrap does not: it lifts a stored key,
 * whose note-off lies past the seam and will never render, and leaves a key the
 * player is holding down — no DAW takes a musician's hands off the keyboard
 * where a region starts again.
 */
export type AudioGraphSendMidiNoteCommand = Readonly<{
    kind: 'send-midi-note';
    target: AudioGraphDeviceTarget;
    note: number;
    velocity: number;
    /** `0` through `15`. */
    channel: number;
    /** Source-owned voice identity for destinations that allocate beyond the MIDI channel/pitch pair. */
    voiceId?: number;
    isNoteOn: boolean;
}>;

/**
 * One channel voice message the player sent, passed through to a hosted
 * instrument (#7685): a control change (any controller, RPN and NRPN selects,
 * data entry and channel-mode messages included, as the wire bytes), a pitch
 * bend, or channel pressure.
 *
 * MIDI thru. It reaches the plugin at the head of the first block the backend
 * renders after this batch is applied, playing or stopped, and merges with the
 * stored messages the transport plays rather than taking over from them: a live
 * message lands at the block head and a stored one at its own frame, so the
 * last one to reach the instrument wins. A pedal it presses is the player's
 * foot, never tracked as stored, so no stop, locate or loop wrap lifts it, and
 * no edge moves a bend, pressure or controller it set. The renderer stops
 * sending to a session it parks, which carries no live input until the next
 * Play.
 *
 * Only a device the backend hosts as a plugin takes it; a built-in body voices
 * keys alone and is refused, as is a channel the wire has no room for.
 */
export type AudioGraphSendMidiChannelCommand = Readonly<{
    kind: 'send-midi-channel';
    target: AudioGraphDeviceTarget;
    /** `0` through `15`. */
    channel: number;
    message: AudioGraphMidiChannelMessage;
}>;

/**
 * The controller, pedal and bend state in force where a transport edge lands,
 * restored to a hosted instrument (#7685).
 *
 * Queued at the head of the next block like {@link AudioGraphSendMidiChannelCommand},
 * but it is stored material, not the player's hands: a pedal it presses is owed
 * a lift by the next stop, locate or loop wrap, as one a stored message pressed
 * is. It rides the batch that moves the transport, right after its
 * `set-transport`: a play start's roll (`rollNativeSessionTransport`, folded at
 * the position the roll's final admission lands on) or a locate's own batch
 * (`repositionNativeLiveGraphSession`), both from `entryChaseCommands`. The
 * engine banks it in the drain that moves the playhead, behind the lifts that
 * move owes, so a stored message the store delivers from the new position
 * afterwards is not overwritten by it; the note arm that follows chases
 * nothing. Refused for a device that is not a hosted plugin.
 */
export type AudioGraphChaseMidiChannelCommand = Readonly<{
    kind: 'chase-midi-channel';
    target: AudioGraphDeviceTarget;
    /** `0` through `15`. */
    channel: number;
    message: AudioGraphMidiChannelMessage;
}>;

/** A hold the player can have on a hosted instrument: a pedal, or the pitch wheel. */
export type AudioGraphLiveHold = 'sustain' | 'sostenuto' | 'soft' | 'wheel';

/**
 * Let go the pedals and the wheel the player holds live, when input stops
 * reaching the hosted instrument that took it (#7685).
 *
 * The engine answers from its own record of what the player holds: it lifts a
 * pedal the player holds or put down (unless stored playback holds it too, when
 * only the player's claim ends) and recentres a wheel the player left bent. A
 * live message sent after it supersedes it, in order. It is idempotent: sent
 * twice, or where nothing is held, it does nothing.
 *
 * It names no track or device, because live input reaches exactly one target at
 * a time. `channel` absent means all sixteen; `holds` absent means all four, and
 * an empty list is refused.
 */
export type AudioGraphReleaseLiveHoldsCommand = Readonly<{
    kind: 'release-live-holds';
    /** `0` through `15`. */
    channel?: number;
    holds?: readonly AudioGraphLiveHold[];
}>;

/** One realized native Grand Boule body. Its generation is supplied by the live engine. */
export type AudioGraphGrandBoulePreviewTarget = Readonly<{
    deviceId: string;
    generation: string;
}>;

export type AudioGraphStartGrandBoulePreviewCommand = Readonly<{
    kind: 'start-grand-boule-preview';
    target: AudioGraphDeviceTarget;
    generation: string;
    strikeId: number;
    note: number;
    velocity: number;
}>;

export type AudioGraphReleaseGrandBoulePreviewCommand = Readonly<{
    kind: 'release-grand-boule-preview';
    target: AudioGraphDeviceTarget;
    generation: string;
    strikeId: number;
}>;

/**
 * Apply one live controller message now on a device that sinks notes.
 *
 * The pedal route. MIDI clips carry no controller lanes, so a controller is
 * always live: it reaches the device at the head of the first block the backend
 * renders after this batch is applied, playing or stopped, because a pedal
 * under the player's foot names no timeline position either.
 *
 * Nothing is queued. A controller is a state write on the device rather than a
 * frame-stamped event, so it applies ahead of the notes the same block renders
 * — which is what makes a damper pressed before a key sustain the note that key
 * sounds.
 *
 * No transport edge lifts a pedal — a stop, a locate and a loop wrap all
 * leave the player's foot exactly where it stands. A stop or a locate kills
 * the sounding voices of an instrument a pedal is holding instead, because
 * their note-offs cannot discharge a held key and nothing else would stop it
 * ringing for the rest of the session. A loop wrap only strands the release
 * its own store scheduled, so it neither lifts the pedal nor kills the voice.
 */
export type AudioGraphSendMidiControlCommand = Readonly<{
    kind: 'send-midi-control';
    target: AudioGraphDeviceTarget;
    /** `0` through `127`. */
    controller: number;
    /** `0` through `127`, as the wire carries it — never a normalized fraction. */
    value: number;
    /** `0` through `15`. */
    channel: number;
}>;

/**
 * Drop the device's scheduled notes between `fromTime` and `toTime`.
 *
 * Half-open, so a producer rewriting one bar clears exactly its span and the
 * note starting the next bar borders the window without being inside it.
 * `toTime` of `null` is the end of the store, so `0` with a null end clears it.
 *
 * A clear naming a device holding no note store is refused by name, on the
 * same terms as `schedule-midi`, so a producer clears only devices it could
 * have scheduled.
 */
export type AudioGraphClearMidiCommand = Readonly<{
    kind: 'clear-midi';
    target: AudioGraphDeviceTarget;
    fromTime: number;
    toTime: number | null;
}>;
