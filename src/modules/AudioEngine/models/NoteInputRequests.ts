/**
 * Structured request objects for live per-note input to built-in instruments.
 *
 * Device addresses stay positional: a pad-addressed voice is identified by its
 * pad, and a melodic voice by its pitch. The optional timing, channel and
 * source-voice fields travel together as an object so each device receives the
 * fields it understands without another positional slot.
 */

export type NoteExpressionRequest = Readonly<{
    note: number;
    channel: number;
    bendSemitones: number;
    pressure: number;
    slide: number;
    sampleFrame?: number;
}>;

export type CrumbsNoteOnOptions = Readonly<{
    channel?: number;
    voiceId?: number;
}>;

export type ToasterNoteOnOptions = Readonly<{
    sampleFrame?: number;
    channel?: number;
    voiceId?: number;
}>;

export type LevainNoteOnOptions = Readonly<{
    channel?: number;
    articulationId?: number;
}>;
