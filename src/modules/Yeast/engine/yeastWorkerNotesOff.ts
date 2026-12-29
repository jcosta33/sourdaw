import { YEAST_MIDI_EVENT_KIND } from '../models/YeastWorkerProtocol';

import type { YeastNoteOffIdentity, YeastNotesOffPayload } from '../events/YeastNotesOffPayload';
import type { MidiEvent } from '../models/MidiEvent';

function recordNoteOff(
    notesOffByTrack: Map<string, YeastNoteOffIdentity[]>,
    seenByTrackAndChannel: Map<string, Map<number, Set<string>>>,
    event: MidiEvent
): void {
    if (event.kind.type !== YEAST_MIDI_EVENT_KIND.noteOff || !event.trackId) {
        return;
    }
    const trackId = event.trackId;
    const kind = event.kind;
    const seenByChannel = seenByTrackAndChannel.get(trackId) ?? new Map<number, Set<string>>();
    const seenIdentities = seenByChannel.get(kind.channel) ?? new Set<string>();
    // One off per voice instance, plus one per identityless pitch:
    // distinct instances of the same pitch retire distinct voices, so
    // only an exact identity repeat collapses (#4873). The
    // identityless key is per note — a constant here would drop the
    // second distinct note's off in one settle batch and hang its
    // voice.
    let identityKey: string;
    if (event.noteInstanceId !== undefined) {
        identityKey = `instance:${event.noteInstanceId}`;
    } else {
        identityKey = `pitch:${kind.note}`;
    }
    if (seenIdentities.has(identityKey)) {
        return;
    }
    seenIdentities.add(identityKey);
    seenByChannel.set(kind.channel, seenIdentities);
    seenByTrackAndChannel.set(trackId, seenByChannel);

    const noteOffs = notesOffByTrack.get(trackId) ?? [];
    const identity: YeastNoteOffIdentity = {
        channel: kind.channel,
        note: kind.note,
    };
    if (event.noteInstanceId !== undefined) {
        identity.noteInstanceId = event.noteInstanceId;
    }
    if (Number.isFinite(event.timeSamples)) {
        identity.sampleFrame = event.timeSamples;
    }
    noteOffs.push(identity);
    notesOffByTrack.set(trackId, noteOffs);
}

export function collectYeastWorkerNotesOff(events: readonly MidiEvent[]): YeastNotesOffPayload[] {
    const notesOffByTrack = new Map<string, YeastNoteOffIdentity[]>();
    const seenByTrackAndChannel = new Map<string, Map<number, Set<string>>>();
    for (const event of events) {
        recordNoteOff(notesOffByTrack, seenByTrackAndChannel, event);
    }
    return Array.from(notesOffByTrack, ([trackId, noteOffs]) => ({ trackId, noteOffs }));
}
