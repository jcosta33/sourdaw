import { type Dispatch, type SetStateAction, useEffect } from 'react';

import { onMidiNoteOff } from '../../useCases/midiEventSubscribers/onMidiNoteOff';
import { onMidiNoteOn } from '../../useCases/midiEventSubscribers/onMidiNoteOn';
import { onMidiPedalCc } from '../../useCases/midiEventSubscribers/onMidiPedalCc';
import { setGrandBouleSostenuto } from '../../useCases/setGrandBouleSostenuto';
import { setGrandBouleSustain } from '../../useCases/setGrandBouleSustain';
import { setGrandBouleUnaCorda } from '../../useCases/setGrandBouleUnaCorda';
import { type GrandBouleLastNote } from '../components/GrandBouleStringsScreen';
import { midiToPianoKey } from '../helpers/grandBouleStringsModel';

import { pedalContinuous, pedalEngaged } from './grandBoulePanelModel';

import type { createGrandBouleStore } from '../../stores/grandBouleStore';

export type GrandBouleLastNoteState = {
    deviceId: string;
    note: GrandBouleLastNote | null;
};

export type GrandBouleVelocityEvent = {
    deviceId: string;
    velocity: number;
    sequence: number;
};

export function createVelocityEvent(
    previous: GrandBouleVelocityEvent | null,
    deviceId: string,
    velocity: number
): GrandBouleVelocityEvent {
    let sequence = 1;
    if (previous !== null) {
        sequence = previous.sequence + 1;
    }
    return { deviceId, velocity, sequence };
}

export type GrandBoulePanelMidiOptions = {
    deviceId: string;
    storeRef: { current: ReturnType<typeof createGrandBouleStore> };
    setExternalNotes: Dispatch<SetStateAction<ReadonlyMap<number, number>>>;
    setLastVelocityEvent: Dispatch<SetStateAction<GrandBouleVelocityEvent | null>>;
    setLastNote: Dispatch<SetStateAction<GrandBouleLastNoteState>>;
};

export function useGrandBoulePanelMidi({
    deviceId,
    storeRef,
    setExternalNotes,
    setLastVelocityEvent,
    setLastNote,
}: GrandBoulePanelMidiOptions): void {
    // Subscribe to external MIDI note events so the visual keyboard reflects
    // notes played on a physical controller (e.g. Akai). Re-subscribe when the
    // device changes so the filters and store writes target the new device.
    useEffect(() => {
        const unsubs = [
            onMidiNoteOn(({ deviceId: eventDeviceId, midiNote, velocity }) => {
                if (eventDeviceId && eventDeviceId !== deviceId) {
                    return;
                }
                const roundedVelocity = Math.round(velocity * 127);
                setLastVelocityEvent((previous) => createVelocityEvent(previous, deviceId, roundedVelocity));
                if (midiToPianoKey(midiNote) !== null) {
                    setLastNote({ deviceId, note: { midiNote, velocity: roundedVelocity } });
                }
                setExternalNotes((prev) => {
                    const next = new Map(prev);
                    next.set(midiNote, velocity);
                    return next;
                });
            }),
            onMidiNoteOff(({ deviceId: eventDeviceId, midiNote }) => {
                if (eventDeviceId && eventDeviceId !== deviceId) {
                    return;
                }
                setExternalNotes((prev) => {
                    if (!prev.has(midiNote)) {
                        return prev;
                    }
                    const next = new Map(prev);
                    next.delete(midiNote);
                    return next;
                });
            }),
            onMidiPedalCc(({ deviceId: eventDeviceId, cc, value }) => {
                if (eventDeviceId && eventDeviceId !== deviceId) {
                    return;
                }
                // `value` is `number | boolean`; narrow it at runtime (never
                // `as`-cast) and route through the pedal use cases so the store
                // stays clamped/consistent.
                //
                // No engine: this is an echo of a pedal `routePedalToBodies`
                // has already delivered to both bodies. Writing it again would
                // re-send the identical value and queue a second native
                // controller message for every movement the panel is open for.
                const liveStore = storeRef.current;
                if (cc === 64) {
                    setGrandBouleSustain({ store: liveStore, position: pedalContinuous(value) });
                } else if (cc === 66) {
                    setGrandBouleSostenuto({ store: liveStore, engaged: pedalEngaged(value) });
                } else if (cc === 67) {
                    setGrandBouleUnaCorda({ store: liveStore, engaged: pedalEngaged(value) });
                }
            }),
        ];
        return () => {
            for (const unsub of unsubs) {
                unsub();
            }
            setExternalNotes(new Map());
            setLastNote({ deviceId: '', note: null });
            setLastVelocityEvent(null);
        };
    }, [deviceId, storeRef, setExternalNotes, setLastVelocityEvent, setLastNote]);
}
