import { describe, it, expect, beforeEach, vi } from 'vitest';

import { midiStore } from '../../../stores/midiStore';
import { setNoteProbability } from '../setNoteProbability';

function note(id: string) {
    return {
        id,
        pitch: 60,
        startBeat: 0,
        duration: 0.25,
        velocity: 100,
    };
}

describe('setNoteProbability', () => {
    beforeEach(() => {
        midiStore.set({
            notesByClipId: {
                c1: [note('n1'), note('n2')],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
    });

    it('should set probability on the matching note and clamp to 0–100', () => {
        setNoteProbability('c1', 'n1', 150);
        expect(midiStore.value?.notesByClipId.c1?.find((node) => node.id === 'n1')?.probability).toBe(100);
        setNoteProbability('c1', 'n1', -10);
        expect(midiStore.value?.notesByClipId.c1?.find((node) => node.id === 'n1')?.probability).toBe(0);
    });

    it('removes the stored probability from the matching note when given undefined', () => {
        midiStore.set({
            notesByClipId: {
                c1: [
                    { ...note('n1'), probability: 0, pressure: 42 },
                    { ...note('n2'), probability: 100 },
                ],
            },
            ccByClipId: {},
            pitchBendByClipId: {},
        });
        const setSpy = vi.spyOn(midiStore, 'set');
        try {
            setNoteProbability('c1', 'n1', undefined);
            expect(setSpy).toHaveBeenCalledTimes(1);
            const writtenNote = setSpy.mock.calls[0]?.[0]?.notesByClipId.c1?.[0];
            expect(writtenNote).not.toHaveProperty('probability');
            expect(writtenNote?.pressure).toBe(42);
        } finally {
            setSpy.mockRestore();
        }
        expect(midiStore.value?.notesByClipId.c1?.[0]).not.toHaveProperty('probability');
        expect(midiStore.value?.notesByClipId.c1?.[0]?.pressure).toBe(42);
        expect(midiStore.value?.notesByClipId.c1?.[1]?.probability).toBe(100);
    });

    it('keeps a note without probability unset when given undefined', () => {
        const setSpy = vi.spyOn(midiStore, 'set');
        try {
            setNoteProbability('c1', 'n1', undefined);
            expect(setSpy).toHaveBeenCalledTimes(1);
            expect(setSpy.mock.calls[0]?.[0]?.notesByClipId.c1?.[0]).not.toHaveProperty('probability');
        } finally {
            setSpy.mockRestore();
        }
        expect(midiStore.value?.notesByClipId.c1?.[0]).not.toHaveProperty('probability');
        expect(midiStore.value?.notesByClipId.c1?.[1]).not.toHaveProperty('probability');
    });

    it('should not mutate when the clip or store is missing', () => {
        setNoteProbability('missing', 'n1', 50);
        midiStore.set(null);
        setNoteProbability('c1', 'n1', 50);
        expect(midiStore.value).toBeNull();
    });
});
