import { acceptPreparedYeastRuntimeOutputNotes } from '../../engine/yeastRuntime';

import type { MidiEvent } from '../../models/MidiEvent';

export function acceptYeastPreparedOutputNotes(
    events: readonly MidiEvent[],
    fallbackTrackId: string,
    startup: { isCurrent: () => boolean }
): void {
    acceptPreparedYeastRuntimeOutputNotes(events, fallbackTrackId, startup);
}
