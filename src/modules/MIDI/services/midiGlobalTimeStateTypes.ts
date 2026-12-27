import type { MidiCC, MidiNote, MidiPitchBend } from '../models/MidiNote';

export type MidiGlobalTimeState = {
    probabilitySeed: number;
    notesByClipId: Record<string, MidiNote[]>;
    ccByClipId: Record<string, MidiCC[]>;
    pitchBendByClipId: Record<string, MidiPitchBend[]>;
    migratedAbsoluteNoteClipIds?: string[];
};

export type MidiGlobalTimeShiftClip = {
    clipId: string;
    eligible: boolean;
    startBeat: number;
    endBeat: number;
    midiOffsetBeats: number;
};

export type MidiGeneratedNoteIdentityRequest = {
    role: 'split-right' | 'duplicate-clone';
    sourceClipId: string;
    sourceNoteId: string;
    sourceNoteIndex: number;
    targetClipId: string;
};

export type MidiGlobalTimeCommand =
    | {
          type: 'shift';
          atBeat: number;
          beatDelta: number;
          clips: readonly MidiGlobalTimeShiftClip[];
      }
    | {
          type: 'split-notes';
          sourceClipId: string;
          targetClipId: string;
          splitBeat: number;
          discardBeforeBeat?: number;
          /**
           * Media windows of the source clip that stay on the source clip in
           * addition to the stored-position distribution (#5112): a comped
           * loop-pass clip's left fragment plays pass media stored deeper in
           * the shared note array than the cut, so notes overlapping a played
           * window are kept whole — in their own coordinates, beside whatever
           * the boundary distribution below does with them. The fragments'
           * selection windows never read the duplicate copies, and the
           * whole-note copy is what the unsplit comped clip sounds.
           */
          retainOnSourceWindows?: readonly { start: number; end: number }[];
          /**
           * The source loops, so the target is a fragment of its loop and
           * not of the rows after the cut: the target receives an exact copy
           * of every source row in the source's own coordinates and the
           * source keeps all of its rows, and `discardBeforeBeat` and
           * `retainOnSourceWindows` partition nothing. The fragment's content
           * offset and loop anchor (`midiFragmentWindowEntry`) make the copy
           * play the source's passes from the cut on.
           */
          copiesLoopMaterial?: true;
      }
    | {
          type: 'remove-clips';
          clipIds: readonly string[];
      }
    | {
          type: 'copy-notes';
          sourceClipId: string;
          targetClipId: string;
      };

export type TransformMidiGlobalTimeStateInput = {
    state: MidiGlobalTimeState;
    commands: readonly MidiGlobalTimeCommand[];
    targetNoteIds?: readonly string[];
};

export type TransformMidiGlobalTimeStateResult =
    | {
          status: 'rejected';
          hasChanges: false;
          state: MidiGlobalTimeState;
          identityRequests: readonly MidiGeneratedNoteIdentityRequest[];
      }
    | {
          status: 'ready';
          hasChanges: boolean;
          state: MidiGlobalTimeState;
          identityRequests: readonly MidiGeneratedNoteIdentityRequest[];
      };

export type IdentityCursor = {
    requests: MidiGeneratedNoteIdentityRequest[];
    targetNoteIds: readonly string[] | undefined;
    usedNoteIds: Set<string>;
};

export type TransformCommandResult =
    | { status: 'rejected'; state: MidiGlobalTimeState }
    | { status: 'ready'; hasChanges: boolean; state: MidiGlobalTimeState };

export type TransformEventArrayInput<TRow> = {
    events: TRow[];
    windowStartMedia: number;
    beatDelta: number;
    readBeat: (event: TRow) => number;
    withBeat: (event: TRow, beat: number) => TRow;
};

export type TransformedEventArray<TRow> =
    { status: 'rejected' } | { status: 'ready'; hasChanges: boolean; events: TRow[] };

export type TransformEventMapInput<TRow> = {
    eventsByClipId: Record<string, TRow[]>;
    clipsById: ReadonlyMap<string, MidiGlobalTimeShiftClip>;
    atBeat: number;
    beatDelta: number;
    readBeat: (event: TRow) => number;
    withBeat: (event: TRow, beat: number) => TRow;
};

export type TransformedEventMap<TRow> =
    | { status: 'rejected' }
    | {
          status: 'ready';
          hasChanges: boolean;
          eventsByClipId: Record<string, TRow[]>;
      };

export type SplitNotesResult = { status: 'rejected' } | { status: 'ready'; left: MidiNote[]; right: MidiNote[] };
