/**
 * Use case: Polyphonic audio-to-MIDI conversion using @spotify/basic-pitch.
 *
 * Unlike the simple onset-detection in audioToMidi.ts, basic-pitch uses a
 * neural network (TensorFlow.js) to detect polyphonic notes with accurate
 * pitch, velocity, duration, and pitch bends. ~10 MB model, runs entirely
 * in the browser.
 *
 * Package metadata declares Apache-2.0.
 */

import { outputToNotesPoly, noteFramesToTime, addPitchBendsToNoteEvents } from '@spotify/basic-pitch';
import { type BasicPitch, type NoteEventTime } from '@spotify/basic-pitch';

import { logger } from '#/infra/logger/appLogger';
import { MODEL_RELEASE_ADMISSION } from '#/infra/release/modelReleaseAdmission';
import { getAllTracks } from '#/modules/Arrangement/useCases';
import { getCachedAudioBuffer } from '#/modules/AudioEngine/useCases';
import {
    projectRevisionMatchesLiveIgnoringSaveWrites,
    settlePendingProjectWritesAndCaptureRevision,
} from '#/modules/CrdtDocument/useCases';
import { readSecondsAtBeat, readTempoAtBeat } from '#/modules/Transport/stores';

import { loadBasicPitchModel } from '../repositories/loadBasicPitchModel';

import {
    projectAudibleClipWindow,
    type AudibleClipWindow,
    type AudibleSourceSpan,
    type ClipPlaybackFields,
} from './projectAudibleClipWindow';

/**
 * The Basic Pitch neural network was trained on exactly 22 050 Hz input; any
 * other rate must be resampled to this before inference or the model's frame
 * grid (and therefore every detected note's timing) is wrong.
 */
const BASIC_PITCH_SAMPLE_RATE = 22_050;

// ── Types ───────────────────────────────────────────────────────────────

export type PolyphonicAudioToMidiOptions = {
    clipId: string;
    onsetThreshold?: number;
    frameThreshold?: number;
    minNoteLength?: number;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
};

export type PolyphonicAudioToMidiResult = {
    /**
     * Clip-local timeline seconds, measured after the audible source window
     * geometry (trim, source offset, stretch and loop passes).
     */
    notes: NoteEventTime[];
    /** Source clip boundaries, for callers that need to place notes in the timeline. */
    sourceClip: { startBeat: number; endBeat: number; name: string; projectRevision: string; signal?: AbortSignal };
};

// ── Model singleton ─────────────────────────────────────────────────────
//
// §64.2 — Wrap the lazy-loaded Basic Pitch model in a holder object so it
// lives behind a single mutation surface and cannot be reassigned from
// outside this file. The previous `let basicPitchModel` was an exported
// mutable binding pattern we've been systematically retiring.
//
// Concurrent callers share the actual topology-and-weights load. Failed loads
// clear pending so a later conversion can load a fresh model.
const modelHolder: { instance: BasicPitch | null; pending: Promise<BasicPitch> | null } = {
    instance: null,
    pending: null,
};

async function getBasicPitchModel(): Promise<BasicPitch> {
    if (modelHolder.instance) {
        return modelHolder.instance;
    }

    modelHolder.pending ??= (async (): Promise<BasicPitch> => {
        logger.info('[Basic Pitch] Loading bundled model and weights');
        return loadBasicPitchModel();
    })().catch((error: unknown) => {
        modelHolder.pending = null;
        throw error;
    });

    const instance = await modelHolder.pending;
    modelHolder.instance = instance;
    modelHolder.pending = null;
    return instance;
}

// ── Core conversion ─────────────────────────────────────────────────────

type PitchModelOutput = { frames: number[][]; onsets: number[][]; contours: number[][] };

async function evaluatePitchModel(
    model: BasicPitch,
    buffer: AudioBuffer | Float32Array,
    onProgress: PolyphonicAudioToMidiOptions['onProgress']
): Promise<PitchModelOutput> {
    const output: PitchModelOutput = { frames: [], onsets: [], contours: [] };
    await model.evaluateModel(
        buffer,
        (frames, onsets, contours) => {
            // Each callback contains the next unwrapped model window.
            // Keep one ordered frame timeline for notes and pitch bends.
            for (const frame of frames) {
                output.frames.push(frame);
            }
            for (const onset of onsets) {
                output.onsets.push(onset);
            }
            for (const contour of contours) {
                output.contours.push(contour);
            }
        },
        (percent) => {
            onProgress?.(percent);
        }
    );
    return output;
}

async function readAudibleSpanInput(
    buffer: AudioBuffer,
    span: AudibleSourceSpan
): Promise<AudioBuffer | Float32Array | null> {
    if (buffer.sampleRate === BASIC_PITCH_SAMPLE_RATE) {
        const channel = buffer.getChannelData(0);
        const startSample = Math.max(0, Math.min(channel.length, Math.floor(span.startSec * buffer.sampleRate)));
        const endSample = Math.max(
            startSample,
            Math.min(channel.length, Math.floor((span.startSec + span.durationSec) * buffer.sampleRate))
        );
        if (endSample <= startSample) {
            return null;
        }
        return channel.subarray(startSample, endSample);
    }

    const targetLength = Math.max(1, Math.ceil(span.durationSec * BASIC_PITCH_SAMPLE_RATE));
    const offlineCtx = new OfflineAudioContext(1, targetLength, BASIC_PITCH_SAMPLE_RATE);
    const source = offlineCtx.createBufferSource();
    source.buffer = buffer;
    try {
        source.connect(offlineCtx.destination);
        source.start(0, span.startSec, span.durationSec);
        return await offlineCtx.startRendering();
    } finally {
        source.disconnect();
    }
}

type SpanTranscriptionOptions = {
    audible: AudibleClipWindow;
    clipStartSeconds: number;
    onsetThreshold: number;
    frameThreshold: number;
    minNoteLength: number;
    onProgress: PolyphonicAudioToMidiOptions['onProgress'];
    sourceIsCurrent: () => boolean;
};

async function transcribeSpanNotes(
    model: BasicPitch,
    buffer: AudioBuffer,
    span: AudibleSourceSpan,
    options: SpanTranscriptionOptions
): Promise<NoteEventTime[] | null> {
    const evaluationBuffer = await readAudibleSpanInput(buffer, span);
    if (!options.sourceIsCurrent()) {
        return null;
    }
    if (!evaluationBuffer) {
        return [];
    }

    let modelOutput: PitchModelOutput;
    try {
        modelOutput = await evaluatePitchModel(model, evaluationBuffer, options.onProgress);
    } catch (error) {
        logger.error(new Error(`[Basic Pitch] Model evaluation failed: ${String(error)}`));
        return null;
    }
    if (!options.sourceIsCurrent()) {
        return null;
    }

    let noteEvents = outputToNotesPoly(
        modelOutput.frames,
        modelOutput.onsets,
        options.onsetThreshold,
        options.frameThreshold,
        options.minNoteLength,
        true, // inferOnsets
        null, // maxFreq
        null, // minFreq
        true, // melodiaTrick
        5 // energyTolerance
    );

    // Add pitch bends for expressive playing
    noteEvents = addPitchBendsToNoteEvents(modelOutput.contours, noteEvents);

    // Convert frame-based timing to real time within this audible window.
    const notesWithTime = noteFramesToTime(noteEvents);
    return notesWithTime.map((note) => {
        const startSong = options.audible.windowSecondsToSongSeconds(span, note.startTimeSeconds);
        const endSong = options.audible.windowSecondsToSongSeconds(span, note.startTimeSeconds + note.durationSeconds);
        return {
            ...note,
            startTimeSeconds: startSong - options.clipStartSeconds,
            durationSeconds: endSong - startSong,
        };
    });
}

function resolveAudibleWindow(
    clip: ClipPlaybackFields,
    buffer: AudioBuffer,
    clipId: string,
    secondsAtBeat: (beat: number) => number
): AudibleClipWindow | null {
    const audible = projectAudibleClipWindow(
        clip,
        readTempoAtBeat({ beat: clip.startBeat }),
        buffer.duration,
        secondsAtBeat
    );
    if (!audible || audible.spans.length === 0) {
        logger.warn(`[Basic Pitch] No audible source window for clip: ${clipId}`);
        return null;
    }
    return audible;
}

/**
 * Convert an audio clip to MIDI notes using polyphonic pitch detection.
 * This is significantly more accurate than the simple onset-detection
 * approach in audioToMidi.ts, especially for melodic content.
 *
 * @returns Detected notes and transient source authority for the later insertion.
 */
export async function polyphonicAudioToMidi(
    options: PolyphonicAudioToMidiOptions
): Promise<PolyphonicAudioToMidiResult | null> {
    if (!MODEL_RELEASE_ADMISSION.basicPitch) {
        throw new Error('Basic Pitch model artifacts are not admitted in this release');
    }
    const { clipId, onsetThreshold = 0.5, frameThreshold = 0.3, minNoteLength = 11, onProgress } = options;
    if (options.signal?.aborted) {
        return null;
    }
    const projectRevision = settlePendingProjectWritesAndCaptureRevision();
    const sourceIsCurrent = () =>
        options.signal?.aborted !== true && projectRevisionMatchesLiveIgnoringSaveWrites(projectRevision);

    // Find the source clip and its audio buffer
    const clip = getAllTracks()
        .flatMap((time) => time.clips)
        .find((context) => context.id === clipId);
    if (!clip) {
        logger.warn(`[Basic Pitch] Clip not found: ${clipId}`);
        return null;
    }

    const bufferId = clip.audioBufferId ?? clipId;
    const buffer = getCachedAudioBuffer({ bufferId });
    if (!buffer) {
        logger.warn(`[Basic Pitch] Audio buffer not found: ${bufferId}`);
        return null;
    }

    const clipStartBeat = clip.startBeat;
    const secondsAtBeat = (beat: number) => readSecondsAtBeat({ beat });
    const audible = resolveAudibleWindow(clip, buffer, clipId, secondsAtBeat);
    if (!audible) {
        return null;
    }

    logger.info(
        `[Basic Pitch] Starting polyphonic analysis on "${clip.name}" (${String(buffer.duration.toFixed(1))}s)`
    );

    // Run the neural network inference
    let model: BasicPitch;
    try {
        model = await getBasicPitchModel();
    } catch (error) {
        logger.error(new Error(`[Basic Pitch] Model loading failed: ${String(error)}`));
        return null;
    }
    if (!sourceIsCurrent()) {
        return null;
    }

    // If our DAW engine is running at 44.1kHz or 48kHz, we must downsample each audible window.
    if (buffer.sampleRate !== BASIC_PITCH_SAMPLE_RATE) {
        logger.info(`[Basic Pitch] Resampling input from ${buffer.sampleRate}Hz to ${BASIC_PITCH_SAMPLE_RATE}Hz`);
    }

    const clipStartSeconds = secondsAtBeat(clipStartBeat);
    const notes: NoteEventTime[] = [];

    for (const span of audible.spans) {
        const spanNotes = await transcribeSpanNotes(model, buffer, span, {
            audible,
            clipStartSeconds,
            onsetThreshold,
            frameThreshold,
            minNoteLength,
            onProgress,
            sourceIsCurrent,
        });
        if (!spanNotes) {
            return null;
        }
        notes.push(...spanNotes);
    }

    if (notes.length === 0) {
        logger.warn('[Basic Pitch] No notes detected');
        return null;
    }

    logger.info(`[Basic Pitch] Detected ${String(notes.length)} polyphonic notes`);

    return {
        notes,
        sourceClip: {
            startBeat: clipStartBeat,
            endBeat: clip.endBeat,
            name: clip.name,
            projectRevision,
            signal: options.signal,
        },
    };
}
