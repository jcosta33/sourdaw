import { describe, it, expect } from 'vitest';

import { type MidiEvent, type TransportInfo } from '../../../models/MidiEvent';
import { NoteRepeater } from '../NoteRepeater';

import type { YeastPreviewDecisionSink } from '../../YeastPreviewSidecar';

/**
 * Minimal lineage-recording test double for {@link YeastPreviewDecisionSink}.
 *
 * `retainDecisionLineage` returns a distinct positive token per source note so
 * the repeater's lineage bookkeeping engages. We then assert on the recorded
 * restore/release calls — this exercises the contract the repeater relies on
 * (each delayed echo restores its source's lineage on drain; pending lineage is
 * released on reset; overflow marks the stream compromised) without coupling to
 * the sidecar's internal slot layout.
 */
function createLineageSink(): YeastPreviewDecisionSink & {
    restored: Array<{ lineage: number; note: number; target: MidiEvent }>;
    released: number[];
    lostRestores: Array<{ lineage: number; target: MidiEvent }>;
    retained: Array<{ lineage: number; references: number }>;
} {
    let nextToken = 1;
    const restored: Array<{ lineage: number; note: number; target: MidiEvent }> = [];
    const released: number[] = [];
    const lostRestores: Array<{ lineage: number; target: MidiEvent }> = [];
    const retained: Array<{ lineage: number; references: number }> = [];
    return {
        recordDecision() {
            /* decisions recorded by the real sidecar; not under test here */
        },
        transferDecisionLineage() {
            /* passthrough lineage transfer; not used by the repeater */
        },
        retainDecisionLineage(_source: MidiEvent, references = 1) {
            const lineage = nextToken++;
            retained.push({ lineage, references });
            return lineage;
        },
        restoreDecisionLineage(lineage: number, target: MidiEvent) {
            if (lineage < 0) {
                lostRestores.push({ lineage, target });
                return;
            }
            if (target.kind.type === 'noteOn') {
                restored.push({ lineage, note: target.kind.note, target });
            }
        },
        releaseDecisionLineage(lineage: number) {
            if (lineage > 0) {
                released.push(lineage);
            }
        },
        restored,
        released,
        lostRestores,
        retained,
    };
}

const transport: TransportInfo = {
    isPlaying: true,
    ppqPosition: 0,
    bpm: 120,
    sampleRate: 48000,
    barIndex: 0,
    beatInBar: 0,
    timeSigNum: 4,
    timeSigDen: 4,
    loopEnabled: false,
    loopStartPpq: 0,
    loopEndPpq: 0,
};
const note_on = (t: number, n: number, v = 100): MidiEvent => ({
    timeSamples: t,
    kind: { type: 'noteOn', channel: 0, note: n, velocity: v },
});

describe('NoteRepeater', () => {
    it('passes through original event', () => {
        const r = new NoteRepeater('t1');
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60)], out, transport);
        expect(out[0]).toEqual(note_on(0, 60));
    });

    it('generates a repeat note and its matching note off inside the block', () => {
        const r = new NoteRepeater('t2');
        r.setParam('repeat_count', 3);
        const original = note_on(0, 60);
        const out: MidiEvent[] = [];
        r.processMidi([original], out, { ...transport, blockStartSamples: 0, blockEndSamples: 10_000 });

        expect(out).toMatchObject([
            original,
            {
                ...note_on(6_000, 60, 70),
                durationSamples: 3_000,
                noteInstanceId: expect.any(String),
            },
            {
                timeSamples: 9_000,
                kind: { type: 'noteOff', channel: 0, note: 60 },
                noteInstanceId: expect.any(String),
            },
        ]);
        expect(out[2]?.noteInstanceId).toBe(out[1]?.noteInstanceId);
    });

    it('decay reduces velocity on repeats', () => {
        const r = new NoteRepeater('t3');
        r.setParam('repeat_count', 2);
        r.setParam('decay', 0.8);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60, 93)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 20_000,
        });

        const noteOns = out.filter((event) => event.kind.type === 'noteOn');
        expect(noteOns).toMatchObject([note_on(0, 60, 93), note_on(6_000, 60, 74), note_on(12_000, 60, 60)]);
    });

    it('pitch step transposes repeats', () => {
        const r = new NoteRepeater('t4');
        r.setParam('repeat_count', 2);
        r.setParam('pitch_step', 12);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 20_000,
        });

        const noteOns = out.filter((event) => event.kind.type === 'noteOn');
        expect(noteOns.map((event) => event.kind)).toMatchObject([
            { type: 'noteOn', note: 60 },
            { type: 'noteOn', note: 72 },
            { type: 'noteOn', note: 84 },
        ]);
    });

    it('clamps repeat count to at least one repeat', () => {
        const r = new NoteRepeater('t5');
        r.setParam('repeat_count', 0);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 20_000,
        });

        expect(out.filter((event) => event.kind.type === 'noteOn')).toHaveLength(2);
    });

    it('reset clears scheduled events', () => {
        const r = new NoteRepeater('t6');
        const original = note_on(0, 60);
        const initialOut: MidiEvent[] = [];
        r.processMidi([original], initialOut, { ...transport, blockStartSamples: 0, blockEndSamples: 128 });
        expect(initialOut).toEqual([original]);

        r.reset();

        const out: MidiEvent[] = [];
        r.processMidi([], out, { ...transport, blockStartSamples: 128, blockEndSamples: 24_000 });
        expect(out).toEqual([]);
    });

    it('all setParam values accepted', () => {
        const r = new NoteRepeater('t7');
        r.setParam('repeat_count', 5);
        r.setParam('rate_denom', 8);
        r.setParam('decay', 0.6);
        r.setParam('gate', 0.3);
        r.setParam('pitch_step', 7);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60)], out, transport);
        expect(out.length).toBeGreaterThan(0);
    });

    it('computes the exact decay-falloff velocity per repeat (decay 0.5)', () => {
        const r = new NoteRepeater('decay-exact');
        r.setParam('repeat_count', 2);
        r.setParam('decay', 0.5);
        const out: MidiEvent[] = [];
        // velocity 100, decay 0.5 → repeat1 = round(100*0.5)=50, repeat2 = round(100*0.25)=25
        // interval at rate 1/16 = 6000 samples; repeat2 lands at 12000 → need blockEnd past it
        r.processMidi([note_on(0, 60, 100)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 20_000,
        });
        const ons = out.filter((e) => e.kind.type === 'noteOn' && e.noteInstanceId !== undefined);
        expect(ons[0]?.kind).toMatchObject({ velocity: 50 });
        expect(ons[1]?.kind).toMatchObject({ velocity: 25 });
    });

    it.each([
        { pitchStep: 40, expectedPitches: [100, 127, 127, 127] },
        { pitchStep: -40, expectedPitches: [20, 0, 0, 0] },
    ])('clamps repeats with pitch step $pitchStep to the MIDI range', ({ pitchStep, expectedPitches }) => {
        const r = new NoteRepeater('pitch-clamp');
        r.setParam('repeat_count', 4);
        r.setParam('pitch_step', pitchStep);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 30_000,
        });

        const echoes = out.filter((event) => event.kind.type === 'noteOn' && event.noteInstanceId !== undefined);
        expect(echoes.map((event) => event.kind)).toMatchObject(
            expectedPitches.map((note) => ({ type: 'noteOn', note }))
        );
    });

    it('clamps the repeat count to a maximum of 16', () => {
        const r = new NoteRepeater('max-repeat');
        r.setParam('repeat_count', 999); // → 16
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 100_000,
        });
        // original + up to 16 repeats = 17 noteOns
        const ons = out.filter((e) => e.kind.type === 'noteOn');
        expect(ons.length).toBe(17);
    });

    it('clamps the gate param into [0.01, 2]', () => {
        const r = new NoteRepeater('gate-clamp');
        r.setParam('gate', 99); // → 2
        r.setParam('repeat_count', 1);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 20_000,
        });
        const gen = out.find((e) => e.kind.type === 'noteOn' && e.noteInstanceId !== undefined);
        // noteLen = interval * gate(2); interval at rate 1/16 = 0.25 beat = 6000 samples → *2 = 12000
        expect(gen?.durationSamples).toBe(12_000);
    });

    it('clamps the decay param into [0, 1]', () => {
        const r = new NoteRepeater('decay-clamp');
        r.setParam('decay', 5); // → 1 (no falloff)
        r.setParam('repeat_count', 1);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60, 80)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 10_000,
        });
        const gen = out.find((e) => e.kind.type === 'noteOn' && e.noteInstanceId !== undefined);
        expect(gen).toBeDefined();
        // decay 1 → repeat velocity = round(80 * 1^1) = 80 (unchanged)
        expect((gen!.kind as { velocity: number }).velocity).toBe(80);
    });

    it('passes through non-note events unchanged', () => {
        const r = new NoteRepeater('cc');
        const cc = {
            timeSamples: 0,
            kind: { type: 'cc', channel: 0, cc: 7, value: 64 },
        } as MidiEvent;
        const out: MidiEvent[] = [];
        r.processMidi([cc], out, transport);
        expect(out[0]).toBe(cc);
    });

    // Each echo is an exact exponential decay: velocity * decay^echo. decay 0.7,
    // velocity 100 → echo1 = round(70) = 70, echo2 = round(49) = 49, echo3 = round(34.3) = 34.
    // This is the core DSP intent (geometric velocity falloff), not copied output.
    it('applies exact geometric velocity decay across three echoes', () => {
        const r = new NoteRepeater('decay-geo');
        r.setParam('repeat_count', 3);
        r.setParam('decay', 0.7);
        const out: MidiEvent[] = [];
        r.processMidi([note_on(0, 60, 100)], out, {
            ...transport,
            blockStartSamples: 0,
            blockEndSamples: 30_000,
        });
        const echoes = out.filter((e) => e.kind.type === 'noteOn' && e.noteInstanceId !== undefined);
        expect(echoes).toHaveLength(3);
        expect((echoes[0]!.kind as { velocity: number }).velocity).toBe(70);
        expect((echoes[1]!.kind as { velocity: number }).velocity).toBe(49);
        expect((echoes[2]!.kind as { velocity: number }).velocity).toBe(34);
    });

    // replaceParams calls resetParams() first (repeat_count/rate/decay/gate/pitchStep
    // → defaults), then re-applies. The default rate is 1/16, default decay 0.7.
    describe('replaceParams resets params to defaults before re-applying', () => {
        it('restores the default decay after a custom decay is set', () => {
            const r = new NoteRepeater('reset-decay');
            r.setParam('decay', 0.0); // custom: echoes drop to velocity 1
            r.setParam('repeat_count', 1);
            let out: MidiEvent[] = [];
            r.processMidi([note_on(0, 60, 100)], out, {
                ...transport,
                blockStartSamples: 0,
                blockEndSamples: 10_000,
            });
            const echo = out.find((e) => e.kind.type === 'noteOn' && e.noteInstanceId !== undefined);
            expect((echo!.kind as { velocity: number }).velocity).toBe(1); // round(100*0^1) clamped to 1

            // replaceParams with empty map → decay reset to 0.7 default.
            r.replaceParams({});
            r.setParam('repeat_count', 1);
            out = [];
            r.processMidi([note_on(0, 60, 100)], out, {
                ...transport,
                blockStartSamples: 0,
                blockEndSamples: 10_000,
            });
            const restoredEcho = out.find((e) => e.kind.type === 'noteOn' && e.noteInstanceId !== undefined);
            expect((restoredEcho!.kind as { velocity: number }).velocity).toBe(70); // round(100*0.7)
        });
    });

    describe('preview lineage', () => {
        // Intent: when preview capture is active, each delayed echo carries its
        // source note's retained lineage forward — restored as a realized
        // decision on drain, released on early reset, and marked compromised
        // when the per-note echo count overflows the lineage scratch capacity.
        it('restores the source lineage for each echo as it drains', () => {
            const sink = createLineageSink();
            const r = new NoteRepeater('lineage-restore');
            r.setParam('repeat_count', 3);
            const out: MidiEvent[] = [];
            // echoes land at 6000/12000/18000 samples; widen the block to drain all three.
            r.processMidi(
                [note_on(0, 60, 100)],
                out,
                { ...transport, blockStartSamples: 0, blockEndSamples: 20_000 },
                sink
            );

            const echoes = out.filter((e) => e.kind.type === 'noteOn' && e.noteInstanceId !== undefined);
            expect(echoes).toHaveLength(3);
            // Each echo restores the source note's lineage token once.
            expect(sink.restored).toHaveLength(3);
            expect(sink.restored.every((entry) => entry.note === 60)).toBe(true);
            // Nothing was released early — every echo drained and restored.
            expect(sink.released).toHaveLength(0);
        });

        it('releases retained lineage on reset while echoes are still pending', () => {
            const sink = createLineageSink();
            const r = new NoteRepeater('lineage-reset');
            r.setParam('repeat_count', 3);
            // Tiny block: echoes are scheduled but NOT drained (their times lie past blockEnd).
            r.processMidi(
                [note_on(0, 60, 100)],
                [],
                { ...transport, blockStartSamples: 0, blockEndSamples: 128 },
                sink
            );

            // reset() while echoes are pending must release every retained lineage
            // (no leak) and not throw.
            expect(() => r.reset()).not.toThrow();
            expect(sink.released).toHaveLength(3);
            expect(sink.restored).toHaveLength(0);
        });

        it('releases every retained reference on reset after partial admission', () => {
            const sink = createLineageSink();
            const r = new NoteRepeater('lineage-capacity-reset');
            r.setParam('repeat_count', 16);
            r.processMidi(
                Array.from({ length: 31 }, () => note_on(0, 60)),
                [],
                { ...transport, blockStartSamples: 0, blockEndSamples: 128 },
                sink
            );
            r.setParam('repeat_count', 15);
            r.processMidi([note_on(0, 60)], [], { ...transport, blockStartSamples: 0, blockEndSamples: 128 }, sink);
            r.setParam('repeat_count', 2);
            r.processMidi([note_on(128, 64)], [], { ...transport, blockStartSamples: 128, blockEndSamples: 256 }, sink);

            expect(sink.retained).toEqual([
                ...Array.from({ length: 31 }, (_, index) => ({ lineage: index + 1, references: 16 })),
                { lineage: 32, references: 15 },
                { lineage: 33, references: 1 },
            ]);
            expect(sink.restored).toEqual([]);
            expect(sink.lostRestores).toEqual([]);
            r.reset();
            expect(sink.released.toSorted((a, b) => a - b)).toEqual([
                ...Array.from({ length: 31 }, (_, index) => Array<number>(16).fill(index + 1)).flat(),
                ...Array<number>(15).fill(32),
                33,
            ]);
        });

        it('releases lineage to the retained owner when preview is absent at drain', () => {
            // Intent: if a source note retained lineage while preview was active,
            // but the preview sink is later dropped (undefined) before the echoes
            // drain, the repeater must still release the retained lineage back to
            // its owner rather than leak it.
            const sink = createLineageSink();
            const r = new NoteRepeater('lineage-owner-release');
            r.setParam('repeat_count', 2);
            // Retain lineage while preview is present, in a tiny block (echoes pending).
            r.processMidi(
                [note_on(0, 60, 100)],
                [],
                { ...transport, blockStartSamples: 0, blockEndSamples: 128 },
                sink
            );

            // Drain WITHOUT a preview sink — the retained owner must receive releases.
            r.processMidi([], [], { ...transport, blockStartSamples: 0, blockEndSamples: 20_000 });

            expect(sink.released.length).toBe(2);
            expect(sink.restored).toHaveLength(0);
        });

        it('restores the lost marker on the first overflow echo beside the retained echo', () => {
            const sink = createLineageSink();
            const r = new NoteRepeater('lineage-compromised');
            r.setParam('repeat_count', 16);
            r.processMidi(
                Array.from({ length: 31 }, () => note_on(0, 60)),
                [],
                { ...transport, blockStartSamples: 0, blockEndSamples: 128 },
                sink
            );
            r.setParam('repeat_count', 15);
            r.processMidi([note_on(0, 60)], [], { ...transport, blockStartSamples: 0, blockEndSamples: 128 }, sink);
            r.setParam('repeat_count', 2);
            r.processMidi([note_on(128, 64)], [], { ...transport, blockStartSamples: 128, blockEndSamples: 256 }, sink);

            expect(sink.retained.at(-1)).toEqual({ lineage: 33, references: 1 });
            const out: MidiEvent[] = [];
            r.processMidi([], out, { ...transport, blockStartSamples: 256, blockEndSamples: 13_000 }, sink);

            const echoes = out.filter((event) => event.kind.type === 'noteOn' && event.kind.note === 64);
            expect(echoes.map((event) => event.timeSamples)).toEqual([6_128, 12_128]);
            expect(sink.restored.filter((entry) => entry.note === 64)).toEqual([
                { lineage: 33, note: 64, target: echoes[0] },
            ]);
            expect(sink.lostRestores).toEqual([{ lineage: -1, target: echoes[1] }]);
        });
    });
});
