import { beatToSamples, getTempoAtBeat, splitRangeAtTempoChanges, type TempoChange } from '../../models/TempoMap';
import { getBarBeatAtPosition, getTimeSignatureAtBeat, type TimeSignatureChange } from '../../models/TimeSignatureMap';
import { type TransportState } from '../../models/TransportState';

import { assembleLiveYeastNotes } from './assembleLiveYeastNotes';
import { liveMidiProcessor, type BrowserPlayStartup, type LiveMidiProcessorEvent } from './liveMidiProcessor';
import { type LiveYeastIteration, type LiveYeastNote } from './liveYeastNoteContract';
import { createLiveYeastRackPlanner, type LiveYeastBlock, type LiveYeastRackPlanner } from './planLiveYeastRackEvents';

export type { LiveYeastIteration, LiveYeastNote } from './liveYeastNoteContract';

type ProcessLiveYeastTrackBlockInput = {
    context: BaseAudioContext;
    rackId: string;
    trackId: string;
    iterations: readonly LiveYeastIteration[];
    fromBeat: number;
    toBeat: number;
    changes: readonly TempoChange[];
    timeSignatureChanges: TimeSignatureChange[];
    transport: TransportState;
    discontinuityEpoch?: number;
    isCurrent: () => boolean;
    routeLineage?: ReadonlyMap<string, LiveYeastIteration>;
    browserPlayStartup?: BrowserPlayStartup & { allowExtendedStartup: boolean };
};

type ProcessLiveYeastTrackBlockOutput = {
    notesByRoute: Map<string, LiveYeastNote[]>;
    generatedNotes: LiveYeastNote[];
    processedEvents: LiveMidiProcessorEvent[];
    /** For each produced live Yeast note, its processed note-on and the note-offs paired to it. */
    processedEventsByNoteId: Map<string, LiveMidiProcessorEvent[]>;
    /** The startup witness whose prepared outputs these events are. */
    preparedStartup: ProcessLiveYeastTrackBlockInput['browserPlayStartup'];
};

type ProcessLiveYeastBlockInput = {
    context: BaseAudioContext;
    rackId: string;
    trackId: string;
    processor: ReturnType<typeof liveMidiProcessor.read>;
    planner: LiveYeastRackPlanner;
    block: LiveYeastBlock;
    changes: readonly TempoChange[];
    timeSignatureChanges: TimeSignatureChange[];
    transport: TransportState;
    discontinuityEpoch: number | undefined;
    browserPlayStartup: ProcessLiveYeastTrackBlockInput['browserPlayStartup'];
    sampleRate: number;
    tempoMap: {
        defaultTempo: number;
        changes: readonly { beat: number; tempo: number; curve: 'instant' | 'linear' }[];
    };
};

async function processLiveYeastBlock({
    context,
    rackId,
    trackId,
    processor,
    planner,
    block,
    changes,
    timeSignatureChanges,
    transport,
    discontinuityEpoch,
    browserPlayStartup,
    sampleRate,
    tempoMap,
}: ProcessLiveYeastBlockInput): Promise<LiveMidiProcessorEvent[]> {
    const blockTempo = getTempoAtBeat(changes, block.fromBeat, transport.tempo);
    const barBeat = getBarBeatAtPosition(
        timeSignatureChanges,
        block.fromBeat,
        transport.timeSignatureNumerator,
        transport.timeSignatureDenominator
    );
    const blockTimeSignature = getTimeSignatureAtBeat(
        timeSignatureChanges,
        block.fromBeat,
        transport.timeSignatureNumerator,
        transport.timeSignatureDenominator
    );
    const inputEvents = planner.planBlock(block);
    const blockInput: Parameters<typeof processor.processBlock>[0] = {
        context,
        rackId,
        routeId: trackId,
        trackId,
        events: inputEvents,
        blockStartSamples: beatToSamples(changes, block.fromBeat, transport.tempo, sampleRate),
        blockEndSamples: beatToSamples(changes, block.toBeat, transport.tempo, sampleRate),
        transport: {
            sampleRate,
            bpm: blockTempo,
            ppqPosition: block.fromBeat,
            isPlaying: true,
            barIndex: barBeat.bar - 1,
            beatInBar: barBeat.beat - 1 + barBeat.tick / 480,
            timeSigNum: blockTimeSignature.numerator,
            timeSigDen: blockTimeSignature.denominator,
            loopEnabled: transport.loopStart < transport.loopEnd,
            loopStartPpq: transport.loopStart,
            loopEndPpq: transport.loopEnd,
            discontinuityEpoch,
            tempoMap,
        },
        preserveInputTrackIds: true,
    };
    return processLiveBlock(processor, blockInput, browserPlayStartup);
}

function processLiveBlock(
    processor: ReturnType<typeof liveMidiProcessor.read>,
    input: Parameters<typeof processor.processBlock>[0],
    browserPlayStartup: ProcessLiveYeastTrackBlockInput['browserPlayStartup']
) {
    if (browserPlayStartup) {
        input.browserPlayStartup = browserPlayStartup;
    }
    return processor.processBlock(input);
}

export async function processLiveYeastTrackBlock({
    context,
    rackId,
    trackId,
    iterations,
    fromBeat,
    toBeat,
    changes,
    timeSignatureChanges,
    transport,
    discontinuityEpoch,
    isCurrent,
    routeLineage,
    browserPlayStartup,
}: ProcessLiveYeastTrackBlockInput): Promise<ProcessLiveYeastTrackBlockOutput | null> {
    const sampleRate = context.sampleRate;
    const tempoMap = {
        defaultTempo: transport.tempo,
        changes: changes
            .map(({ beat, tempo, curve }) => ({ beat, tempo, curve }))
            .sort((alpha, beta) => alpha.beat - beta.beat),
    };
    const processor = liveMidiProcessor.read('processLiveYeastTrackBlock');
    const processedEvents: LiveMidiProcessorEvent[] = [];
    const planner = createLiveYeastRackPlanner({ iterations, changes, transport, sampleRate });

    for (const block of splitRangeAtTempoChanges(changes, fromBeat, toBeat)) {
        if (!isCurrent()) {
            return null;
        }
        const blockOutput = await processLiveYeastBlock({
            context,
            rackId,
            trackId,
            processor,
            planner,
            block,
            changes,
            timeSignatureChanges,
            transport,
            discontinuityEpoch,
            browserPlayStartup,
            sampleRate,
            tempoMap,
        });
        if (!isCurrent()) {
            return null;
        }
        processedEvents.push(...blockOutput);
    }

    const instanceRecords = planner.instanceRecords();
    const assembledNotes = assembleLiveYeastNotes({
        trackId,
        iterations,
        processedEvents,
        changes,
        transport,
        sampleRate,
        routeLineage,
        headCutBeatsByInstance: instanceRecords.headCutBeatsByInstance,
        sequencerGroovedInstances: instanceRecords.sequencerGroovedInstances,
    });
    return {
        ...assembledNotes,
        processedEvents,
        preparedStartup: browserPlayStartup,
    };
}
