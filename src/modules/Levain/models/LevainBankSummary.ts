import type { InstrumentId } from './LevainPatch';

/** One recording of a sample bank, reduced to what the panel pictures. */
export type LevainBankRecording = {
    articulationId: number;
    rootNote: number;
    loKey: number;
    hiKey: number;
    loVel: number;
    hiVel: number;
    /** Round-robin position among the takes of one key and loudness. */
    take: number;
};

/** The note-on recordings a bank loads at its first microphone position. */
export type LevainBankSummary = {
    instrumentId: InstrumentId;
    recordings: readonly LevainBankRecording[];
    /** Whether the load plays recorded slurs between held notes. */
    recordedSlurs: boolean;
};

/** A load failure to report: of the bank that plays, or of the copy an export or freeze loaded for itself. */
export type LevainLoadFailure = { of: 'live-bank' | 'render'; message: string };

/** What a bank load reports while it runs: the decoded share, a sign of life, or the recordings it is loading. */
export type LevainLoadProgress = number | { type: 'activity' } | { type: 'bank'; summary: LevainBankSummary };
