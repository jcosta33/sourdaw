import { type MidiInputInfo } from '../../../models/WebMidiTypes';

import { type NativeMidiPort } from './listNativeMidiInputs';

export function toNativeMidiInputInfos(ports: readonly NativeMidiPort[]): MidiInputInfo[] {
    return ports.map((port) => ({
        id: port.id,
        name: port.name,
        manufacturer: 'System',
    }));
}
