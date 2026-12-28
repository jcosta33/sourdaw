/**
 * Levain worklet wire protocol: message shapes, parameter translation and the
 * legato wire encodings.
 *
 * Messages from main thread:
 *   { type: 'init' }
 *   { type: 'noteOn', note, velocity, sampleFrame? }
 *   { type: 'noteOff', note, sampleFrame? }
 *   { type: 'allNotesOff' }
 *   { type: 'param', name, value }
 *   { type: 'cc', cc, value, sampleFrame?, stored? }
 *   { type: 'discardStoredCc' }
 *   { type: 'bypass', bypassed }
 *   { type: 'beginSampleBank', bankKey, instrumentId, loadToken }
 *   { type: 'abortSampleBank', loadToken }
 *   { type: 'beginSample', loadToken, sampleId, frameCount, channels, sampleRate }
 *   { type: 'sampleChunk', loadToken, sampleId, floatOffset, data }
 *   { type: 'sealSample', loadToken, sampleId }
 *   { type: 'zoneDescriptorChunk', loadToken, start, descriptors }
 *   { type: 'addLegatoTransition', loadToken, sampleId, interval, ... }
 *   { type: 'reserveZoneTables', loadToken, numArticulations, numMics, lutEntries, arenaEntries }
 *   { type: 'zoneTableChunk', loadToken, table: 'lut' | 'arena', start, data }
 *   { type: 'sealZoneTables', loadToken }
 *   { type: 'commitSampleBank', loadToken }
 *   { type: 'releaseRetiredBank', loadToken }
 *   { type: 'releaseDisposedBanks' }
 *   { type: 'dispose' }
 *
 * A sample uploads in three kinds of message so none copies more than a
 * bounded chunk on the render thread: `beginSample` reserves the sample's
 * whole storage (the upload's one allocation), each `sampleChunk` copies at
 * most one chunk into it and allocates nothing, and `sealSample` publishes the
 * sample once every float is there. The engine enforces the chunk ceiling.
 * Each written chunk is answered with `sampleChunkWritten { loadToken,
 * sampleId, floatOffset }`, which paces the loader: it leaves only a few chunks
 * unacknowledged, so the worklet's queue never holds a long run of them. A
 * refused chunk is answered by `sampleBankError` instead, never by both.
 *
 * A bank's zone tables are computed off the render thread (the loader's
 * zone-table builder runs in a Worker) and staged the same way:
 * `reserveZoneTables` reserves their storage (the staging's one allocation),
 * each `zoneTableChunk` appends at most one chunk of LUT or arena entries after
 * the engine checks every one, and `sealZoneTables` installs them in O(1).
 * Each written chunk is answered with `zoneTableChunkWritten { loadToken, table, start }`,
 * which paces the loader with the same budget as the sample chunks. Every role
 * stages its own tables: zones are per processor, only PCM is shared.
 *
 * Only an in-flight follower's upload decision carries `ownerLoadToken`:
 * its exact current PCM owner. A cached-ready decision has no dependency.
 *
 * `commitSampleBank` commits the sealed bank (the owner publishes its PCM
 * first; a follower holds the commit until the owner's bank publishes) with a
 * call that allocates and frees nothing: the bank it replaces waits in the
 * engine's retired slot. Aborting a staged bank does the same with the staged
 * bank, an open zone-table reservation included. The host frees it with `releaseRetiredBank` messages of its
 * own, one bounded step each, answered by
 * `retiredBankReleased { loadToken, done }`. Nothing frees a bank inside the
 * commit, the abort or `process()`.
 *
 * A disposed processor frees nothing in `dispose`. The host then sends
 * `releaseDisposedBanks`, one bounded step per message, answered by
 * `disposedBanksReleased { done }`: a step releases the retired bank, else
 * retires the sounding bank, else (both slots empty) frees the engine, which
 * then holds nothing bank-sized. A disposed processor, faulted or not, honours
 * only that message and a repeated `dispose`, which it answers by posting
 * `disposed` again, and posts nothing for every other message.
 *
 * A faulted processor that has not been disposed drops every message except
 * `dispose`, which it answers with `disposed` and starts the drain, and
 * `beginSampleBank` and `releaseRetiredBank`, which it answers by posting its
 * `error` again, so a host that began listening after the fault still learns
 * that no answer will come. A fault before internal initialization also refuses
 * a later `init` with that original error: partial WASM creation is not retried.
 * A terminal buffered-replay fault follows internal initialization, so a later
 * `init` is silent even though no healthy `ready` was posted.
 *
 * ADR 0052's Message contract tables every answer by state.
 */

import type { LevainZoneDescriptor } from '#/infra/audioWorklet/levainZoneDescriptorChunk';

export const PARAM_MAP: Record<string, string> = {
    masterGain: 'master_gain',
    humanize: 'humanize',
    legatoEnabled: 'legato_enabled',
    vibratoDepth: 'vibrato_depth',
    autoDivisi: 'auto_divisi',
    autoDivisiSize: 'auto_divisi_size',
    autoArticulation: 'auto_articulation',
    ensembleTiming: 'ensemble_timing',
    attackSpread: 'attack_spread',
    pitchConvergence: 'pitch_convergence',
};

/**
 * Wire encodings for `LevainInstance::add_legato_transition`, which takes the
 * DSP's `TransitionType` and `Dynamic` discriminants as `u8`. Kept here rather
 * than as numbers on the wire so a mismatch is a name, not a silently wrong
 * lookup key.
 */
export const LEGATO_TRANSITION_TYPE_IDS: Record<string, number> = {
    slurred: 0,
    portamento: 1,
};
export const LEGATO_DYNAMIC_IDS: Record<string, number> = {
    pp: 0,
    p: 1,
    mp: 2,
    mf: 3,
    f: 4,
    ff: 5,
};

export type LevainAddLegatoTransitionMsg = {
    type: 'addLegatoTransition';
    loadToken: number;
    sampleId: number;
    interval: number;
    transitionType: string;
    dynamic: string;
    crossfadeOutMs: number;
    /** Microphone position the recording belongs to; absent means shared. */
    micId?: number;
};

export type LevainSampleChunkMsg = {
    type: 'sampleChunk';
    loadToken: number;
    sampleId: number;
    floatOffset: number;
    data: Float32Array;
};

/**
 * One chunk of a staged bank's zone tables: LUT entries as interleaved
 * (offset, count) words, or arena entries as zone ids, starting at entry
 * `start` of that table.
 */
export type LevainZoneTableChunkMsg = {
    type: 'zoneTableChunk';
    loadToken: number;
    table: 'lut' | 'arena';
    start: number;
    data: Uint32Array;
};

/**
 * MPE per-note expression (audit MD-2). Values arrive already normalised to
 * engine units by `applyNoteExpression`, so the worklet only routes them.
 */
export type NoteExpressionMsg = {
    type: 'noteExpression';
    note: number;
    channel: number;
    bendSemitones: number;
    pressure: number;
    slide: number;
    sampleFrame?: number;
};

export type LevainVoiceMessage =
    | { type: 'init' }
    | {
          type: 'noteOn';
          note: number;
          velocity: number;
          sampleFrame?: number;
          channel?: number;
          articulationId?: number;
      }
    | { type: 'noteOff'; note: number; sampleFrame?: number; channel?: number }
    | NoteExpressionMsg
    | { type: 'allNotesOff' }
    | { type: 'param'; name: string; value: number }
    // `stored` marks a move stored clip playback posted, as against one a
    // performer played: `discardStoredCc` drops only those while they are queued.
    | { type: 'cc'; cc: number; value: number; sampleFrame?: number; stored?: boolean }
    | { type: 'discardStoredCc' }
    | { type: 'bypass'; bypassed: boolean };

export type LevainSampleStagingMessage =
    | {
          type: 'beginSample';
          loadToken: number;
          sampleId: number;
          frameCount: number;
          channels: number;
          sampleRate: number;
      }
    | LevainSampleChunkMsg
    | { type: 'sealSample'; loadToken: number; sampleId: number };

export type LevainZoneStagingMessage =
    | { type: 'zoneDescriptorChunk'; loadToken: number; start: number; descriptors: LevainZoneDescriptor[] }
    | LevainAddLegatoTransitionMsg
    | {
          type: 'reserveZoneTables';
          loadToken: number;
          numArticulations: number;
          numMics: number;
          lutEntries: number;
          arenaEntries: number;
      }
    | LevainZoneTableChunkMsg
    | { type: 'sealZoneTables'; loadToken: number };

export type LevainBankMessage =
    | { type: 'beginSampleBank'; bankKey: string; instrumentId: string; loadToken: number }
    | { type: 'abortSampleBank'; loadToken: number }
    | { type: 'commitSampleBank'; loadToken: number }
    | { type: 'releaseRetiredBank'; loadToken: number }
    | { type: 'releaseDisposedBanks' }
    | { type: 'dispose' };

export type LevainMsg = LevainVoiceMessage | LevainSampleStagingMessage | LevainZoneStagingMessage | LevainBankMessage;

export type LevainQueued =
    | {
          type: 'noteOn';
          note: number;
          velocity: number;
          sampleFrame: number;
          channel?: number;
          articulationId?: number;
      }
    | { type: 'noteOff'; note: number; sampleFrame: number; channel?: number }
    | (NoteExpressionMsg & { sampleFrame: number })
    | { type: 'cc'; cc: number; value: number; sampleFrame: number; stored?: boolean };

export type LevainInboundMessage = LevainMsg | LevainQueued;
