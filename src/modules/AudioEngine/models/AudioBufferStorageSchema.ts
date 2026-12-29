export const AUDIO_BUFFER_DATABASE_NAME = 'sourdaw-audio';
export const AUDIO_BUFFER_DATABASE_VERSION = 5;
export const AUDIO_BUFFER_PCM_STORE = 'buffers';
export const STORED_PCM_RANGE_BYTES = 256 * 1024;

/** Everything the age and size collectors read, split out of the record so that
 * moving a timestamp does not rewrite the audio next to it.
 *
 * IndexedDB has no partial update, so `put`ting a record back to change
 * `lastAccessed` rewrites the PCM. The record keeps its own `lastAccessed` and
 * `sizeInBytes` fields so a row can be back-filled for a record written before
 * this store existed. */
export const AUDIO_BUFFER_METADATA_STORE = 'bufferMeta';
