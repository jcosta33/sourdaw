/**
 * Allocates one voice identity for a live note-on.
 *
 * A MIDI channel is not a source identity: two routed sources can reach the
 * same destination pad or generate the same pitch on one channel. The identity
 * is therefore unique per held live note and carried through the instrument
 * control that threads it into the engine, so a release addresses only the
 * voices that note owns.
 */
let nextLiveVoiceId = 1;

export function allocateLiveVoiceId(): number {
    const voiceId = nextLiveVoiceId;
    nextLiveVoiceId = nextLiveVoiceId === 0xffff_ffff ? 1 : nextLiveVoiceId + 1;
    return voiceId;
}
