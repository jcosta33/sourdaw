import { useState } from 'react';

import { type createGrandBouleStore } from '../../stores/grandBouleStore';
import { type ResolvedGrandBouleEngine } from '../../useCases/resolveGrandBouleEngine';
import { startGrandBoulePreviewNote } from '../../useCases/startGrandBoulePreviewNote';

import { mergeDisplayNotes } from './grandBoulePanelModel';
import { useGrandBoulePanelMidi } from './useGrandBoulePanelMidi';

export type GrandBoulePanelNotesOptions = {
    deviceId: string;
    engine: ResolvedGrandBouleEngine;
    store: ReturnType<typeof createGrandBouleStore>;
    storeRef: { current: ReturnType<typeof createGrandBouleStore> };
};

export function useGrandBoulePanelNotes({ deviceId, engine, store, storeRef }: GrandBoulePanelNotesOptions) {
    const [externalNotes, setExternalNotes] = useState<ReadonlyMap<number, number>>(() => new Map());
    const [previewNotes, setPreviewNotes] = useState<ReadonlyMap<object, { midiNote: number; velocity: number }>>(
        () => new Map()
    );
    const [lastVelocity, setLastVelocity] = useState(0);
    const activeNotes = mergeDisplayNotes(externalNotes, previewNotes);

    useGrandBoulePanelMidi({ deviceId, storeRef, setExternalNotes, setLastVelocity });

    const handlePreviewNote = (midiNote: number, velocity: number): (() => void) | undefined => {
        const release = startGrandBoulePreviewNote({ engine, store, midiNote, velocity });
        if (release === undefined) {
            return undefined;
        }
        const owner = {};
        setLastVelocity(Math.round(velocity * 127));
        setPreviewNotes((previous) => new Map(previous).set(owner, { midiNote, velocity }));
        return () => {
            release();
            setPreviewNotes((previous) => {
                const next = new Map(previous);
                next.delete(owner);
                return next;
            });
        };
    };

    const resetNotes = (): void => {
        setExternalNotes(new Map());
        setPreviewNotes(new Map());
    };

    return { activeNotes, lastVelocity, handlePreviewNote, resetNotes };
}
