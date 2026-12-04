import {
    setLiveAudioBufferReferenceReader,
    type LiveAudioBufferReferenceReader,
} from '../stores/liveAudioBufferReferences';

/**
 * Hand the audio cache the reader for the buffer ids the open arrangement
 * references, replacing any earlier one. The cache never evicts those ids, so a
 * clip added after the project loaded keeps its PCM for playback and export.
 * The composition root makes this binding because the arrangement owns the
 * references and the reader must see every later edit.
 */
export function configureLiveAudioBufferReferences(next: LiveAudioBufferReferenceReader): void {
    setLiveAudioBufferReferenceReader(next);
}
