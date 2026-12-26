import { disarmNativeLiveAutomationWriter } from './disarmNativeLiveAutomationWriter';
import { disarmNativeLiveMidiWriter } from './disarmNativeLiveMidiWriter';
import { nativeLiveAutomationWriter } from './nativeLiveAutomationWriterState';
import { nativeLiveMidiWriter } from './nativeLiveMidiWriterState';

function automationWriterIsEmpty(automationEpoch: number | null): boolean {
    return (
        nativeLiveAutomationWriter.epoch === automationEpoch &&
        (nativeLiveAutomationWriter.pass?.targets.length ?? 0) === 0 &&
        (nativeLiveAutomationWriter.pass?.loopTargets?.length ?? 0) === 0
    );
}

function midiWriterIsEmpty(midiEpoch: number | null): boolean {
    return (
        nativeLiveMidiWriter.epoch === midiEpoch &&
        (nativeLiveMidiWriter.pass?.targets.length ?? 0) === 0 &&
        nativeLiveMidiWriter.owedClears.size === 0
    );
}

export function disarmEmptyTempoLoopWriters(automationEpoch: number | null, midiEpoch: number | null): void {
    if (automationWriterIsEmpty(automationEpoch)) {
        disarmNativeLiveAutomationWriter();
    }
    if (midiWriterIsEmpty(midiEpoch)) {
        disarmNativeLiveMidiWriter();
    }
}
