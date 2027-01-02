import { type RefObject, useState, useRef, useEffect } from 'react';

import { logger } from '#/infra/logger/appLogger';
import {
    beginAudioPreviewIntent,
    getAudioContext,
    playAudioBufferPreview,
    playAudioPreviewTone,
    readAudioEngine,
} from '#/modules/AudioEngine/useCases';
import { auditionOutputStore } from '#/modules/ControlRoom/stores';
import { prepareTempoSyncedPreview } from '#/modules/Transport/useCases';
import { notifyUser } from '#/utils/Notification/notifyUser';
import { readSampleOutline, type SampleOutline } from '#/utils/sampleOutline';

import { renderPresetPreview } from '../../useCases/renderPresetPreview';

import {
    createOwner,
    observePresetReady,
    releaseRequest,
    type AudioPreviewIntent,
    type Owner,
    type PresetTerminal,
    type PreviewTerminal,
    type PreviewRequest,
} from './previewRequest';

type PreviewSchedule = NonNullable<Parameters<typeof playAudioBufferPreview>[0]['schedule']>;

export type PreviewHandle = {
    playingId: string | null;
    play: (id: string, source: AudioBuffer | { kind: 'preset'; presetId: string }, schedule?: PreviewSchedule) => void;
    playTone: (id: string, frequency: number, durationSec: number) => void;
    playFile: (id: string, file: File, schedule?: PreviewSchedule) => Promise<void>;
    stop: () => void;
};

type LibraryPreviewHandle = Pick<PreviewHandle, 'playingId' | 'stop'> & {
    prepareSync: (sourceBpm: number) => PreviewSchedule | null;
    gain: number;
    setGain: (gain: number) => void;
    begin: (options?: { failureMessage?: string }) => {
        signal: AbortSignal;
        isCurrent: () => boolean;
        play: PreviewHandle['play'];
        playFile: PreviewHandle['playFile'];
        stop: () => void;
    } | null;
    auditioned: SampleOutline | null;
    playheadSeconds: () => number | null;
};

type SidebarPreviewHandle = PreviewHandle & {
    prepareSync: LibraryPreviewHandle['prepareSync'];
    library: LibraryPreviewHandle;
};

const SYNC_UNAVAILABLE_MESSAGES: Record<Parameters<Parameters<typeof prepareTempoSyncedPreview>[1]>[0], string> = {
    stopped: 'Start project playback to audition in Sync mode.',
    looping: 'Sync audition needs a reachable bar. Align meter changes to bar lines and use instant tempo changes.',
    'native-output': 'Sync audition needs Web Audio playback. Use Raw audition with native playback.',
    clock: 'The playback clock is changing. Play the sample again once playback is steady.',
    'timing-changed': 'Project timing changed. Play the sample again to sync it to the new timing.',
    ramp: 'This preview crosses a tempo ramp. Use Raw audition for this sample.',
    'source-tempo': 'This source BPM is outside the playback range at the current project tempo.',
};

const DEFAULT_PREVIEW_GAIN = 0.7;

type PreviewState = {
    requestRef: RefObject<PreviewRequest | 'unmounted' | null>;
    setPlayingId: (id: string | null) => void;
    outline?: { jobRef: RefObject<AudioPreviewIntent | null>; publish: (outline: SampleOutline) => void };
};
type PreviewFailure = (owner: Owner, error: unknown) => void;

function ownsRequest(state: PreviewState, request: PreviewRequest): boolean {
    return state.requestRef.current === request;
}

function clearRequest(state: PreviewState, request: PreviewRequest): void {
    if (ownsRequest(state, request)) {
        state.requestRef.current = null;
        state.setPlayingId(null);
    }
}

function retireRequest(state: PreviewState, request: PreviewRequest): void {
    releaseRequest(request);
    clearRequest(state, request);
}

function stopPreview(state: PreviewState): void {
    const request = state.requestRef.current;
    if (request === 'unmounted') {
        return;
    }
    if (request === null) {
        state.setPlayingId(null);
        return;
    }
    retireRequest(state, request);
}

function abortPreview(state: PreviewState, owner: Owner): void {
    const request = owner.request;
    const closing = request.phase === 'settled';
    const terminal = request.terminal;
    const internalCleanup = terminal?.phase === 'cleanup-current' || terminal?.phase === 'cleanup-retired';
    request.phase = 'settled';
    if (terminal && !closing && !internalCleanup) {
        terminal.phase = 'revoked';
    }
    owner.stop();
    if (ownsRequest(state, request) && !closing) {
        state.setPlayingId(null);
        if (!internalCleanup) {
            state.requestRef.current = null;
        }
    }
}

function admitPreview(state: PreviewState, library = false): Owner | null {
    const previous = state.requestRef.current;
    if (previous === 'unmounted') {
        return null;
    }
    const request: PreviewRequest = { phase: 'admitting', owner: null, terminal: null, library };
    // Teardown and engine admission can synchronously start a newer hook request.
    state.requestRef.current = request;
    if (previous) {
        releaseRequest(previous);
    }
    if (!ownsRequest(state, request) || request.phase !== 'admitting') {
        return null;
    }
    state.setPlayingId(null);
    const owner = createOwner(request, beginAudioPreviewIntent());
    request.owner = owner;
    if (!ownsRequest(state, request) || request.phase !== 'admitting' || !owner.intent.isCurrent()) {
        releaseRequest(request);
        clearRequest(state, request);
        return null;
    }
    request.phase = 'active';
    owner.intent.signal.addEventListener('abort', () => abortPreview(state, owner), { once: true });
    return owner;
}

function isCurrentPreview(state: PreviewState, owner: Owner): boolean {
    return ownsRequest(state, owner.request) && owner.request.phase === 'active' && owner.intent.isCurrent();
}

function finishPreview(state: PreviewState, owner: Owner): void {
    if (owner.request.phase !== 'settled') {
        clearRequest(state, owner.request);
    }
}

function reportPreviewFailure(state: PreviewState, owner: Owner, error: unknown, message?: string): void {
    if (!isCurrentPreview(state, owner)) {
        return;
    }
    releaseRequest(owner.request);
    if (ownsRequest(state, owner.request)) {
        state.setPlayingId(null);
        logger.warn(new Error('Browser audio preview failed', { cause: error }));
        if (message) {
            notifyUser(message, 'warning');
        }
        clearRequest(state, owner.request);
    }
}

function settleTerminal(state: PreviewState, owner: Owner, terminal: PreviewTerminal): void {
    if (ownsRequest(state, owner.request) && owner.request.terminal === terminal) {
        terminal.phase = 'settled';
    }
}

function reportTerminalFailure(state: PreviewState, owner: Owner, terminal: PreviewTerminal, error: unknown): void {
    if (!ownsRequest(state, owner.request) || terminal.phase === 'settled' || terminal.phase === 'revoked') {
        return;
    }
    const eligible = isCurrentPreview(state, owner) || terminal.phase === 'cleanup-current';
    // Release can synchronously publish a newer request, so retain this claim until it returns.
    releaseRequest(owner.request, true);
    if (!ownsRequest(state, owner.request)) {
        return;
    }
    terminal.phase = 'settled';
    state.setPlayingId(null);
    if (eligible) {
        logger.warn(new Error('Browser audio preview failed', { cause: error }));
        if (ownsRequest(state, owner.request)) {
            notifyUser(terminal.message, 'error');
        }
    }
    clearRequest(state, owner.request);
}

function resumePreviewContext(
    state: PreviewState,
    owner: Owner,
    onFailure: PreviewFailure = (currentOwner, error) => reportPreviewFailure(state, currentOwner, error)
): Promise<void> {
    const context = getAudioContext();
    const resuming = context.state === 'suspended' ? context.resume() : Promise.resolve();
    void resuming.catch((error: unknown) => onFailure(owner, error));
    return resuming;
}

/**
 * Reads what a waveform needs from the decoded audio, so nothing keeps the audio. The read holds an intent of its
 * own: it outlasts a preview that is stopped or plays out, and an engine reset still ends it.
 */
function readAuditionedOutline(outline: PreviewState['outline'], id: string, buffer: AudioBuffer): void {
    if (!outline) {
        return;
    }
    outline.jobRef.current?.release();
    const job = beginAudioPreviewIntent();
    outline.jobRef.current = job;
    void readSampleOutline(id, buffer, job.signal)
        .then((read) => {
            if (read) {
                outline.publish(read);
            }
        })
        .catch((error: unknown) => logger.warn(new Error('Could not read the sample outline', { cause: error })))
        .finally(() => job.release());
}

function startPreviewBuffer(
    state: PreviewState,
    owner: Owner,
    id: string,
    buffer: AudioBuffer,
    options: {
        playbackIntent?: AudioPreviewIntent;
        onFailure?: PreviewFailure;
        schedule?: PreviewSchedule;
        libraryGainRef?: RefObject<number>;
        route?: 'cue';
    } = {}
): ReturnType<typeof playAudioBufferPreview> {
    const {
        playbackIntent = owner.intent,
        onFailure = (currentOwner, error) => reportPreviewFailure(state, currentOwner, error),
        schedule,
        libraryGainRef,
        route,
    } = options;
    if (!isCurrentPreview(state, owner)) {
        return null;
    }
    const input: Parameters<typeof playAudioBufferPreview>[0] = {
        buffer,
        gain: libraryGainRef?.current ?? DEFAULT_PREVIEW_GAIN,
        intent: playbackIntent,
        onEnded: () => finishPreview(state, owner),
    };
    if (route) {
        input.route = route;
    }
    if (schedule) {
        input.schedule = schedule;
    }
    const playback = playAudioBufferPreview(input);
    if (playback === null) {
        return null;
    }
    owner.stop = playback.stop;
    owner.playheadSeconds = playback.playheadSeconds;
    if (libraryGainRef) {
        owner.setGain = playback.setGain;
        readAuditionedOutline(state.outline, id, buffer);
    }
    if (isCurrentPreview(state, owner)) {
        state.setPlayingId(id);
    }
    void playback.ready.catch((error: unknown) => onFailure(owner, error));
    return playback;
}

async function preparePreset(
    state: PreviewState,
    owner: Owner,
    terminal: PresetTerminal,
    id: string,
    presetId: string
): Promise<void> {
    const onFailure: PreviewFailure = (_owner, error) => reportTerminalFailure(state, owner, terminal, error);
    try {
        await resumePreviewContext(state, owner, onFailure);
        if (!isCurrentPreview(state, owner)) {
            return;
        }
        const prepared = await renderPresetPreview({
            presetId,
            sampleRate: getAudioContext().sampleRate,
            signal: owner.intent.signal,
            isCurrent: () => isCurrentPreview(state, owner),
        });
        if (!isCurrentPreview(state, owner)) {
            return;
        }
        if (prepared === null || !prepared.isCurrent()) {
            retireRequest(state, owner.request);
            return;
        }
        void terminal.readyOutcome.then((outcome) => {
            if (outcome.status !== 'failed' || !ownsRequest(state, owner.request)) {
                return;
            }
            if (!isCurrentPreview(state, owner) || !prepared.isCurrent()) {
                retireRequest(state, owner.request);
                return;
            }
            reportTerminalFailure(state, owner, terminal, outcome.error);
        });
        const playbackIntent: Owner['intent'] = {
            ...owner.intent,
            isCurrent: () => isCurrentPreview(state, owner) && prepared.isCurrent(),
            release: () => {
                if (ownsRequest(state, owner.request) && terminal.phase === 'pending') {
                    terminal.phase =
                        isCurrentPreview(state, owner) && prepared.isCurrent() ? 'cleanup-current' : 'cleanup-retired';
                }
                owner.intent.release();
            },
        };
        const playback = startPreviewBuffer(state, owner, id, prepared.buffer, { playbackIntent, onFailure });
        if (playback === null) {
            retireRequest(state, owner.request);
            return;
        }
        await playback.ready;
        settleTerminal(state, owner, terminal);
    } catch (error: unknown) {
        reportTerminalFailure(state, owner, terminal, error);
    }
}

function playPreview(
    state: PreviewState,
    id: string,
    source: Parameters<PreviewHandle['play']>[1],
    options: { schedule?: PreviewSchedule; libraryGainRef?: RefObject<number>; owner?: Owner; route?: 'cue' } = {}
): void {
    const { schedule, libraryGainRef, route } = options;
    const owner = options.owner ?? admitPreview(state);
    if (owner === null) {
        return;
    }
    if ('kind' in source) {
        const terminal: PresetTerminal = {
            readyOutcome: observePresetReady(owner.intent),
            phase: 'pending',
            message: 'Could not preview this preset. Try another sound.',
        };
        owner.request.terminal = terminal;
        state.setPlayingId(id);
        void preparePreset(state, owner, terminal, id, source.presetId);
        return;
    }
    if (schedule) {
        const onFailure: PreviewFailure = (currentOwner, error) =>
            reportPreviewFailure(state, currentOwner, error, 'Could not start the synced sample preview.');
        state.setPlayingId(id);
        void resumePreviewContext(state, owner, onFailure)
            .then(() => startPreviewBuffer(state, owner, id, source, { schedule, onFailure, libraryGainRef, route }))
            .catch((error: unknown) => onFailure(owner, error));
        return;
    }
    void resumePreviewContext(state, owner);
    startPreviewBuffer(state, owner, id, source, { libraryGainRef, route });
}

function playPreviewTone(state: PreviewState, id: string, frequency: number, durationSec: number): void {
    const owner = admitPreview(state);
    if (owner === null) {
        return;
    }
    void resumePreviewContext(state, owner);
    const playback = playAudioPreviewTone(frequency, durationSec, owner.intent);
    if (playback === null) {
        return;
    }
    owner.stop = playback.stop;
    if (isCurrentPreview(state, owner)) {
        state.setPlayingId(id);
    }
    void playback.ready.catch((error: unknown) => reportPreviewFailure(state, owner, error));
}

async function playPreviewFile(
    state: PreviewState,
    id: string,
    file: File,
    options: { schedule?: PreviewSchedule; libraryGainRef?: RefObject<number>; owner?: Owner; route?: 'cue' } = {}
): Promise<void> {
    const { schedule, libraryGainRef, route } = options;
    const owner = options.owner ?? admitPreview(state);
    if (owner === null) {
        return;
    }
    let onFailure: PreviewFailure | undefined;
    if (schedule) {
        onFailure = (currentOwner, error) =>
            reportPreviewFailure(state, currentOwner, error, 'Could not prepare the synced sample preview.');
        state.setPlayingId(id);
    }
    try {
        await resumePreviewContext(state, owner, onFailure);
        if (!isCurrentPreview(state, owner)) {
            return;
        }
        const bytes = await file.arrayBuffer();
        if (!isCurrentPreview(state, owner)) {
            return;
        }
        const buffer = await getAudioContext().decodeAudioData(bytes);
        if (isCurrentPreview(state, owner)) {
            startPreviewBuffer(state, owner, id, buffer, { schedule, onFailure, libraryGainRef, route });
        }
    } catch (error: unknown) {
        if (onFailure) {
            onFailure(owner, error);
        } else if (isCurrentPreview(state, owner)) {
            // Unsupported files remain a best-effort browser preview.
            retireRequest(state, owner.request);
        }
    }
}

function unmountPreview(state: PreviewState): void {
    state.outline?.jobRef.current?.release();
    const request = state.requestRef.current;
    state.requestRef.current = 'unmounted';
    if (request && request !== 'unmounted') {
        releaseRequest(request);
    }
}

function readSoundingOwner(state: PreviewState): Owner | null {
    const request = state.requestRef.current;
    if (request && request !== 'unmounted' && request.owner && isCurrentPreview(state, request.owner)) {
        return request.owner;
    }
    return null;
}

async function playImportedPreview({
    state,
    owner,
    id,
    buffer,
    libraryGainRef,
    route,
    message,
}: {
    state: PreviewState;
    owner: Owner;
    id: string;
    buffer: AudioBuffer;
    libraryGainRef: RefObject<number>;
    route: 'cue' | undefined;
    message: string;
}): Promise<void> {
    const terminal: PreviewTerminal = { phase: 'pending', message };
    owner.request.terminal = terminal;
    const onFailure: PreviewFailure = (_owner, error) => reportTerminalFailure(state, owner, terminal, error);
    const playbackIntent: AudioPreviewIntent = {
        ...owner.intent,
        release: () => {
            if (ownsRequest(state, owner.request) && terminal.phase === 'pending') {
                terminal.phase = isCurrentPreview(state, owner) ? 'cleanup-current' : 'cleanup-retired';
            }
            owner.intent.release();
        },
    };
    try {
        const context = getAudioContext();
        if (context.state === 'suspended') {
            await context.resume();
        }
        if (!isCurrentPreview(state, owner)) {
            return;
        }
        const playback = startPreviewBuffer(state, owner, id, buffer, {
            playbackIntent,
            onFailure,
            libraryGainRef,
            route,
        });
        if (!playback) {
            onFailure(owner, new Error('Imported preview playback was unavailable'));
            return;
        }
        await playback.ready;
        settleTerminal(state, owner, terminal);
    } catch (error: unknown) {
        onFailure(owner, error);
    }
}

function beginLibraryPreview(
    state: PreviewState,
    libraryGainRef: RefObject<number>,
    options?: { failureMessage?: string }
): ReturnType<LibraryPreviewHandle['begin']> {
    const owner = admitPreview(state, true);
    if (!owner) {
        return null;
    }
    let route: 'cue' | undefined;
    if (auditionOutputStore.value === 'cue') {
        const original = owner.intent;
        const audioEngine = readAudioEngine();
        if (!audioEngine.admitCuePreview(original)) {
            if (options?.failureMessage) {
                reportPreviewFailure(state, owner, new Error('Cue preview is unavailable'), options.failureMessage);
            } else {
                retireRequest(state, owner.request);
            }
            return null;
        }
        route = 'cue';
        owner.intent = { ...original, isCurrent: () => audioEngine.isCuePreviewCurrent(original) };
    }
    // An audition that was admitted makes the one before it stale, whether or not it ever sounds.
    state.outline?.jobRef.current?.release();
    return {
        signal: owner.intent.signal,
        isCurrent: () => isCurrentPreview(state, owner),
        play: (id, source, schedule) => {
            if (options?.failureMessage && !('kind' in source) && !schedule) {
                void playImportedPreview({
                    state,
                    owner,
                    id,
                    buffer: source,
                    libraryGainRef,
                    route,
                    message: options.failureMessage,
                });
                return;
            }
            playPreview(state, id, source, { owner, schedule, libraryGainRef, route });
        },
        playFile: (id, file, schedule) => playPreviewFile(state, id, file, { owner, schedule, libraryGainRef, route }),
        stop: () => retireRequest(state, owner.request),
    };
}

export const usePreviewAudio = (): SidebarPreviewHandle => {
    const requestRef = useRef<PreviewRequest | 'unmounted' | null>(null);
    const [playingId, setPlayingId] = useState<string | null>(null);
    const [gain, setGain] = useState(DEFAULT_PREVIEW_GAIN);
    const libraryGainRef = useRef(gain);
    const [auditioned, setAuditioned] = useState<SampleOutline | null>(null);
    const outlineJobRef = useRef<AudioPreviewIntent | null>(null);
    useEffect(() => {
        if (requestRef.current === 'unmounted') {
            requestRef.current = null;
        }
        return () =>
            unmountPreview({ requestRef, setPlayingId, outline: { jobRef: outlineJobRef, publish: setAuditioned } });
    }, []);
    const state = { requestRef, setPlayingId, outline: { jobRef: outlineJobRef, publish: setAuditioned } };
    useEffect(() => {
        let previous = auditionOutputStore.value;
        return auditionOutputStore.subscribe((next) => {
            if (next === previous) {
                return;
            }
            previous = next;
            const request = requestRef.current;
            if (request && request !== 'unmounted' && request.library) {
                retireRequest({ requestRef, setPlayingId }, request);
            }
        });
    }, []);
    const prepareSync: LibraryPreviewHandle['prepareSync'] = (sourceBpm) =>
        prepareTempoSyncedPreview(sourceBpm, (reason) => notifyUser(SYNC_UNAVAILABLE_MESSAGES[reason], 'warning'));
    return {
        playingId,
        library: {
            playingId,
            gain,
            setGain: (value) => {
                if (!Number.isFinite(value) || value < 0 || value > 1) {
                    return;
                }
                libraryGainRef.current = value;
                setGain(value);
                readSoundingOwner(state)?.setGain?.(value);
            },
            prepareSync,
            begin: (options) => beginLibraryPreview(state, libraryGainRef, options),
            stop: () => stopPreview(state),
            auditioned,
            playheadSeconds: () => readSoundingOwner(state)?.playheadSeconds?.() ?? null,
        },
        prepareSync,
        play: (id, source, schedule) => playPreview({ requestRef, setPlayingId }, id, source, { schedule }),
        playTone: (id, frequency, durationSec) =>
            playPreviewTone({ requestRef, setPlayingId }, id, frequency, durationSec),
        playFile: (id, file, schedule) => playPreviewFile({ requestRef, setPlayingId }, id, file, { schedule }),
        // Leaving the tab also gives up a read that a Library stop left running.
        stop: () => {
            outlineJobRef.current?.release();
            stopPreview({ requestRef, setPlayingId });
        },
    };
};
