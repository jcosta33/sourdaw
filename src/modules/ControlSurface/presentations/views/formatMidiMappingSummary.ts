import { type MidiMapping } from '../../stores/midiLearnStore';

export function formatMidiMappingSummary(mappings: readonly MidiMapping[]): string {
    const [first] = mappings;
    if (!first) {
        return '';
    }

    if (mappings.length === 1) {
        return `MIDI CC ${String(first.cc)} (ch ${String(first.channel + 1)})`;
    }

    const formatted = mappings
        .map((mapping) => `MIDI CC ${String(mapping.cc)} (ch ${String(mapping.channel + 1)})`)
        .join(', ');
    return `${String(mappings.length)} controls: ${formatted}`;
}
