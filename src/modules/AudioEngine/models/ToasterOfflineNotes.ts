export const TOASTER_OFFLINE_NOTES_ADMITTED = 'offline-toaster-notes-admitted';

export type ToasterNoteMessage =
    | {
          type: 'noteOn';
          pad: number;
          velocity: number;
          note?: number;
          sampleFrame?: number;
          channel?: number;
          voiceId?: number;
      }
    | { type: 'noteOff'; pad: number; sampleFrame?: number; channel?: number; voiceId?: number };

export type ToasterOfflineNote = ToasterNoteMessage & { sampleFrame: number };

export type AdmitToasterOfflineNotes = {
    type: 'admit-offline-toaster-notes';
    notes: ToasterOfflineNote[];
};
