export const FERMENTER_OFFLINE_NOTES_ADMITTED = 'offline-fermenter-notes-admitted';

export type FermenterNoteMessage =
    | { type: 'noteOn'; note: number; velocity: number; sampleFrame?: number; channel?: number }
    | { type: 'noteOff'; note: number; sampleFrame?: number; channel?: number }
    /** MPE values arrive normalized to engine units by applyNoteExpression. */
    | {
          type: 'noteExpression';
          note: number;
          channel: number;
          bendSemitones: number;
          pressure: number;
          slide: number;
          sampleFrame?: number;
      };

export type FermenterOfflineNote = FermenterNoteMessage & { sampleFrame: number };

export type AdmitFermenterOfflineNotes = {
    type: 'admit-offline-fermenter-notes';
    notes: FermenterOfflineNote[];
};
