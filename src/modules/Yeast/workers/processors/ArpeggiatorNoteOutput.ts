import { type MidiEvent } from '../../models/MidiEvent';
import { type ActiveNote, ScheduledEventQueue } from '../MidiProcessor';

import type { YeastPreviewDecisionSink } from '../YeastPreviewSidecar';

export type GeneratedNoteOn = MidiEvent & {
    durationSamples: number;
    kind: Extract<MidiEvent['kind'], { type: 'noteOn' }>;
};

export class ArpeggiatorNoteOutput {
    private activeGenerated: ActiveNote[] = [];
    private scheduled = new ScheduledEventQueue();
    private readonly drainScratch: MidiEvent[] = [];
    private pendingRatchets: Array<{ event: GeneratedNoteOn; probability: number | null }> = [];
    constructor(private readonly id: string) {}
    cancel(): void {
        this.pendingRatchets.length = 0;
    }
    defer(event: GeneratedNoteOn, probability: number | null): void {
        this.pendingRatchets.push({ event, probability });
    }
    reset(): void {
        this.activeGenerated = [];
        this.scheduled.clear();
        this.cancel();
    }

    emitPendingRatchets(output: MidiEvent[], end: number, preview?: YeastPreviewDecisionSink): void {
        this.pendingRatchets.sort((a, b) => a.event.timeSamples - b.event.timeSamples);
        let write = 0;
        for (const pending of this.pendingRatchets) {
            if (pending.event.timeSamples < end) {
                this.expireNotes(output, pending.event.timeSamples);
                this.emitGeneratedNote(pending.event, pending.probability, output, preview);
            } else {
                this.pendingRatchets[write++] = pending;
            }
        }
        this.pendingRatchets.length = write;
    }

    emitGeneratedNote(
        noteOn: GeneratedNoteOn,
        probability: number | null,
        output: MidiEvent[],
        preview?: YeastPreviewDecisionSink
    ): void {
        const { channel, note, velocity } = noteOn.kind;
        const duration = noteOn.durationSamples;
        output.push(noteOn);
        preview?.recordDecision(
            noteOn.timeSamples,
            duration,
            note,
            velocity,
            probability,
            true,
            this.id,
            noteOn.trackId,
            noteOn
        );
        const offTime = noteOn.timeSamples + duration;
        this.scheduled.push({
            timeSamples: offTime,
            trackId: noteOn.trackId,
            noteInstanceId: noteOn.noteInstanceId,
            kind: { type: 'noteOff', channel, note },
        });
        this.activeGenerated.push({
            channel,
            note,
            noteInstanceId: noteOn.noteInstanceId,
            offTimeSamples: offTime,
            trackId: noteOn.trackId,
        });
    }

    expireNotes(output: MidiEvent[], now: number): void {
        // Audio-thread: in-place removal avoids two .filter() allocations
        let writeIdx = 0;
        for (const node of this.activeGenerated) {
            if (node.offTimeSamples <= now) {
                output.push({
                    timeSamples: node.offTimeSamples,
                    trackId: node.trackId,
                    noteInstanceId: node.noteInstanceId,
                    kind: { type: 'noteOff', channel: node.channel, note: node.note },
                });
                // Keep the scheduled queue in sync: the off is emitted here,
                // so the queue must not re-emit it at the block-end drain.
                this.scheduled.removeNoteOff(
                    node.trackId,
                    node.channel,
                    node.note,
                    node.offTimeSamples,
                    node.noteInstanceId
                );
            } else {
                this.activeGenerated[writeIdx] = node;
                writeIdx++;
            }
        }
        this.activeGenerated.length = writeIdx;
    }

    drainScheduledNoteOffs(output: MidiEvent[], blockEnd: number, trackId: string | undefined): void {
        const drained = this.drainScratch;
        drained.length = 0;
        this.scheduled.drainRangeInto(0, blockEnd, drained, trackId);
        for (const event of drained) {
            output.push(event);
            if (event.kind.type === 'noteOff') {
                this.removeActiveGenerated(event);
            }
        }
        drained.length = 0;
    }

    private removeActiveGenerated(event: MidiEvent): void {
        if (event.kind.type !== 'noteOff') {
            return;
        }
        const { trackId, timeSamples, noteInstanceId } = event;
        const { channel, note } = event.kind;
        const idx = this.activeGenerated.findIndex(
            (an) =>
                an.trackId === trackId &&
                an.channel === channel &&
                an.note === note &&
                an.offTimeSamples === timeSamples &&
                (noteInstanceId === undefined || an.noteInstanceId === noteInstanceId)
        );
        if (idx !== -1) {
            this.activeGenerated.splice(idx, 1);
        }
    }
}
