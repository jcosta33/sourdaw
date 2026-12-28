/** The identities a global time edit mints, fixed when its command is admitted. */
export type GlobalTimeReplayClipRole = 'insert-right' | 'delete-right' | 'delete-discard' | 'duplicate-copy';

export type GlobalTimeReplayClip = {
    readonly role: GlobalTimeReplayClipRole;
    readonly sourceTrackId: string;
    readonly sourceClipId: string;
    readonly targetClipId: string;
};

export type GlobalTimeReplayMidiNoteRole = 'split-right' | 'duplicate-clone';

export type GlobalTimeReplayMidiNote = {
    readonly role: GlobalTimeReplayMidiNoteRole;
    readonly sourceClipId: string;
    readonly sourceNoteId: string;
    readonly sourceNoteIndex: number;
    readonly targetClipId: string;
    readonly targetNoteId: string;
};

export type GlobalTimeReplayMidiPlan = {
    readonly version: 1;
    readonly notes: readonly GlobalTimeReplayMidiNote[];
};

export type GlobalTimeReplayOperation =
    | { readonly type: 'insert'; readonly atBeat: number; readonly durationBeats: number }
    | { readonly type: 'delete'; readonly startBeat: number; readonly endBeat: number }
    | { readonly type: 'duplicate'; readonly startBeat: number; readonly endBeat: number };

export type GlobalTimeReplayPlan = {
    readonly version: 1;
    readonly operation: GlobalTimeReplayOperation;
    readonly clips: readonly GlobalTimeReplayClip[];
    readonly midi: GlobalTimeReplayMidiPlan;
};
