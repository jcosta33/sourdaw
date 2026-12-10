import { addConcretePulseMidi } from './addConcretePulseMidi';
import { createConcretePulseTracks } from './createConcretePulseTracks';
import { finalizeConcretePulse } from './finalizeConcretePulse';
import { restoreConcretePulseAutomation } from './restoreConcretePulseAutomation';

/**
 * Concrete Pulse — 132 BPM F minor, 80 bars of editable, club-focused techno.
 * Every part is MIDI: no rendered buffers or external samples are required.
 */
export async function createConcretePulseDemo(): Promise<void> {
    const tracks = createConcretePulseTracks();
    addConcretePulseMidi(tracks);
    restoreConcretePulseAutomation(tracks);
    await finalizeConcretePulse(tracks);
}
