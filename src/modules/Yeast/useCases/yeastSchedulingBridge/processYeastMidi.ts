import { yeastPreviewTap } from '../../engine/yeastPreviewTap';
import { processYeastRuntimeTransaction } from '../../engine/yeastRuntime';
import { readYeastRack, yeastStore } from '../../stores/yeastStore';
import { createYeastRuntimeProjection } from '../createYeastRuntimeProjection';
import { publishYeastRuntimeStatus } from '../publishYeastRuntimeStatus';

import type { MidiEvent, TransportInfo } from '../../models/MidiEvent';

type ProcessYeastMidiInput = {
    context: BaseAudioContext;
    rackId?: string;
    routeId?: string;
    trackId: string;
    events: readonly MidiEvent[];
    blockStartSamples: number;
    blockEndSamples: number;
    transport: TransportInfo;
    preserveInputTrackIds?: boolean;
    onlyWhileRackCurrent?: boolean;
    browserPlayStartup?: {
        isCurrent: () => boolean;
        claimColdStart: () => boolean;
        allowExtendedStartup: boolean;
    };
};

function publishCurrentRuntimeStatus(input: Pick<ProcessYeastMidiInput, 'rackId' | 'browserPlayStartup'>): void {
    if (!input.browserPlayStartup || input.browserPlayStartup.isCurrent()) {
        publishYeastRuntimeStatus(input.rackId);
    }
}

export async function processYeastMidi(input: ProcessYeastMidiInput): Promise<MidiEvent[]> {
    const { onlyWhileRackCurrent, ...blockInput } = input;
    // Racks are per device instance (issue #2422): a caller that names its
    // rack processes that device's rack; one that does not keeps the legacy
    // behaviour of processing the active rack.
    const state = input.rackId !== undefined ? readYeastRack(input.rackId) : yeastStore.value;
    if (!state) {
        return [...input.events];
    }

    const projection = createYeastRuntimeProjection(state.processors);
    const previewScope = {
        rackId: input.rackId ?? input.trackId,
        routeId: input.routeId ?? input.trackId,
        trackId: input.trackId,
    };
    if (projection.length === 0 && !yeastPreviewTap.isEnabled(previewScope)) {
        return [...input.events];
    }
    let output: MidiEvent[];
    try {
        const processed = await processYeastRuntimeTransaction({
            ...blockInput,
            rackId: previewScope.rackId,
            routeId: previewScope.routeId,
            projection,
            onlyWhileProjectionCurrent: onlyWhileRackCurrent,
        });
        publishCurrentRuntimeStatus(input);
        output = processed ?? [...input.events];
    } catch {
        publishCurrentRuntimeStatus(input);
        output = [...input.events];
    }

    return output;
}
