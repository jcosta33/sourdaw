import { logger } from '#/infra/logger/appLogger';
import { runAllEffects } from '#/utils/runEffects';

import { type AudioPreviewIntent } from '../../models/AudioPreviewIntent';

type CueAvailability = 'available' | 'stereo' | 'native' | 'unavailable';
type OutputState = {
    context: AudioContext;
    main: GainNode;
    cue: GainNode;
    cueSplit: ChannelSplitterNode;
    merger: ChannelMergerNode;
    listeners: Set<() => void>;
    active: Map<AbortSignal, AudioPreviewIntent>;
    nativeOwned: boolean;
    applied: boolean;
    disposed: boolean;
    switching: boolean;
    reconfiguring: boolean;
    priorLayout: { channelCount: number; channelInterpretation: ChannelInterpretation } | null;
    availability: CueAvailability;
};

type AuditionOutput = {
    main: GainNode;
    availability(): CueAvailability;
    subscribe(listener: () => void): () => void;
    admitCue(intent: AudioPreviewIntent): boolean;
    resolveCue(intent: AudioPreviewIntent): AudioNode | null;
    isCueCurrent(intent: AudioPreviewIntent): boolean;
    invalidate(): void;
    beginSwitch(): boolean;
    endSwitch(): void;
    refresh(): void;
    setNativeOwned(owned: boolean): void;
    dispose(): void;
};

function stereoInput(context: AudioContext): GainNode {
    const node = context.createGain();
    node.channelCount = 2;
    node.channelCountMode = 'explicit';
    node.channelInterpretation = 'speakers';
    return node;
}

function retire(state: OutputState): void {
    const previous = [...state.active.values()];
    state.active.clear();
    runAllEffects(previous.map((intent) => () => intent.release()));
}

function publish(state: OutputState, next: CueAvailability): void {
    if (state.availability === next) {
        return;
    }
    state.availability = next;
    for (const listener of state.listeners) {
        listener();
    }
}

type Retirement = 'ready' | 'detached' | 'blocked';

function retireCueOutput(state: OutputState): Retirement {
    state.applied = false;
    if (state.priorLayout === null) {
        retire(state);
        return 'ready';
    }
    try {
        runAllEffects([
            () => retire(state),
            () => state.cue.disconnect(),
            () => state.cueSplit.disconnect(),
            () => state.merger.disconnect(),
        ]);
    } catch (error) {
        logger.warn(`Could not retire every Cue output edge: ${String(error)}`);
        return 'blocked';
    }
    const maximum = state.context.destination.maxChannelCount;
    if (maximum === 0) {
        return 'detached';
    }
    try {
        state.context.destination.channelCount = Math.min(state.priorLayout.channelCount, maximum);
        state.context.destination.channelInterpretation = state.priorLayout.channelInterpretation;
        state.priorLayout = null;
        return 'ready';
    } catch (error) {
        logger.warn(`Could not restore the stereo output layout: ${String(error)}`);
        return 'detached';
    }
}

function hasAudibleSink(context: AudioContext): boolean {
    const sinkId = (context as AudioContext & { sinkId?: string | { type: string } }).sinkId;
    return context.state !== 'closed' && typeof sinkId !== 'object';
}

function finishReconfiguration(state: OutputState, availability: CueAvailability): void {
    state.reconfiguring = false;
    publish(state, availability);
}

function matchMainLayout(state: OutputState): void {
    const { channelCount, channelInterpretation } = state.context.destination;
    if (channelCount === 1 || channelCount === 2) {
        state.main.channelCount = channelCount;
        state.main.channelInterpretation = channelInterpretation;
    }
}

function lifecycleUnavailable(state: OutputState): boolean {
    return state.disposed || state.switching;
}

function appliedCueLayout(destination: AudioDestinationNode): boolean {
    return destination.channelCount === 4 && destination.channelInterpretation === 'discrete';
}

function prepareOutput(state: OutputState): boolean {
    if (lifecycleUnavailable(state) || state.reconfiguring) {
        return false;
    }
    state.reconfiguring = true;
    const retirement = retireCueOutput(state);
    if (lifecycleUnavailable(state)) {
        state.reconfiguring = false;
        return false;
    }
    if (retirement === 'blocked') {
        finishReconfiguration(state, 'unavailable');
        return false;
    }
    if (retirement === 'detached') {
        const availability = state.context.destination.maxChannelCount === 0 ? 'stereo' : 'unavailable';
        finishReconfiguration(state, availability);
        return false;
    }
    matchMainLayout(state);
    if (state.nativeOwned) {
        finishReconfiguration(state, 'native');
        return false;
    }
    if (!hasAudibleSink(state.context)) {
        finishReconfiguration(state, 'unavailable');
        return false;
    }
    if (state.context.destination.maxChannelCount < 4) {
        finishReconfiguration(state, 'stereo');
        return false;
    }
    return true;
}

function refresh(state: OutputState): void {
    if (!prepareOutput(state)) {
        return;
    }
    const destination = state.context.destination;
    state.priorLayout = {
        channelCount: destination.channelCount,
        channelInterpretation: destination.channelInterpretation,
    };
    try {
        destination.channelCount = 4;
        destination.channelInterpretation = 'discrete';
        if (!appliedCueLayout(destination)) {
            throw new Error('Four channel destination was not applied');
        }
        state.cue.connect(state.cueSplit);
        state.cueSplit.connect(state.merger, 0, 2);
        state.cueSplit.connect(state.merger, 1, 3);
        state.merger.connect(destination);
        state.applied = true;
        finishReconfiguration(state, 'available');
    } catch (error) {
        logger.warn(`Could not apply the Cue output layout: ${String(error)}`);
        retireCueOutput(state);
        finishReconfiguration(state, 'unavailable');
    }
}

function invalidate(state: OutputState): boolean {
    if (state.disposed || state.reconfiguring) {
        return false;
    }
    state.reconfiguring = true;
    const retirement = retireCueOutput(state);
    finishReconfiguration(state, state.nativeOwned && retirement === 'ready' ? 'native' : 'unavailable');
    return retirement !== 'blocked';
}

function isEligible(state: OutputState, intent: AudioPreviewIntent): boolean {
    if (!intent.isCurrent() || intent.signal.aborted) {
        return false;
    }
    const destination = state.context.destination;
    return (
        state.applied &&
        !state.disposed &&
        !state.switching &&
        !state.reconfiguring &&
        !state.nativeOwned &&
        hasAudibleSink(state.context) &&
        destination.maxChannelCount >= 4 &&
        appliedCueLayout(destination)
    );
}

function isCueCurrent(state: OutputState, intent: AudioPreviewIntent): boolean {
    return isEligible(state, intent) && state.active.has(intent.signal);
}

function admitCue(state: OutputState, intent: AudioPreviewIntent): boolean {
    if (!isEligible(state, intent)) {
        return false;
    }
    state.active.set(intent.signal, intent);
    intent.signal.addEventListener('abort', () => state.active.delete(intent.signal), { once: true });
    return true;
}

function dispose(state: OutputState): void {
    if (state.disposed) {
        return;
    }
    state.disposed = true;
    state.applied = false;
    try {
        runAllEffects([
            () => retire(state),
            () => state.main.disconnect(),
            () => state.cue.disconnect(),
            () => state.cueSplit.disconnect(),
            () => state.merger.disconnect(),
        ]);
    } finally {
        publish(state, 'unavailable');
        state.listeners.clear();
    }
}

/** Owns the last software mapping into the live Web Audio output. */
export function createAuditionOutput(context: AudioContext): AuditionOutput {
    const state: OutputState = {
        context,
        main: stereoInput(context),
        cue: stereoInput(context),
        cueSplit: context.createChannelSplitter(2),
        merger: context.createChannelMerger(4),
        listeners: new Set(),
        active: new Map(),
        nativeOwned: false,
        applied: false,
        disposed: false,
        switching: false,
        reconfiguring: false,
        priorLayout: null,
        availability: 'unavailable',
    };
    state.main.connect(context.destination);
    refresh(state);
    return {
        main: state.main,
        availability: () => state.availability,
        subscribe: (listener) => {
            state.listeners.add(listener);
            return () => state.listeners.delete(listener);
        },
        admitCue: (intent) => admitCue(state, intent),
        resolveCue: (intent) => (isCueCurrent(state, intent) ? state.cue : null),
        isCueCurrent: (intent) => isCueCurrent(state, intent),
        invalidate: () => invalidate(state),
        beginSwitch: () => {
            state.switching = true;
            const retired = invalidate(state);
            if (!retired) {
                state.switching = false;
            }
            return retired;
        },
        endSwitch: () => {
            state.switching = false;
            refresh(state);
        },
        refresh: () => refresh(state),
        setNativeOwned: (owned) => {
            if (state.nativeOwned === owned) {
                return;
            }
            state.nativeOwned = owned;
            refresh(state);
        },
        dispose: () => dispose(state),
    };
}
