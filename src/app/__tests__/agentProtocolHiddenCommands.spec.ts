import { describe, expect, it } from 'vitest';

import { getAgentCapabilityCatalog } from '#/modules/AiRuntime/useCases';
import { getCommandProtocolContracts, getExecutableCommandRegistrations } from '#/modules/Command/useCases';

import { getAgentProtocolManifest } from '../getAgentProtocolManifest';

function partitionByDiscoverability() {
    const registrations = getExecutableCommandRegistrations();
    const named = (discoverability: 'hidden' | 'visible' | 'withheld') =>
        registrations
            .filter((registration) => registration.discoverability === discoverability)
            .map((r) => r.actionType);
    return {
        hidden: named('hidden'),
        visible: named('visible'),
        withheld: named('withheld'),
    };
}

describe('agent protocol publication of hidden commands', () => {
    it('leaves hidden and withheld commands out of the command contract and keeps every visible one available', () => {
        const { hidden, visible, withheld } = partitionByDiscoverability();
        expect(hidden.length).toBeGreaterThan(0);
        // #9976 grounded the six Yeast MIDI-effect commands, so no command is
        // withheld today (executableCommandRegistry.spec.ts pins that state);
        // the hidden commands still exercise the non-visible filter below.
        expect(withheld).toEqual([]);
        expect(visible.length).toBeGreaterThan(0);

        const operations = getCommandProtocolContracts().command.operations;

        expect(operations.filter(({ name }) => hidden.includes(name as never))).toEqual([]);
        expect(operations.filter(({ name }) => withheld.includes(name as never))).toEqual([]);
        expect(operations.map(({ name }) => name)).toEqual(visible);
    });

    it('advertises no hidden or withheld command in the capability catalog the external adapter serves', () => {
        const { hidden, visible, withheld } = partitionByDiscoverability();
        expect(hidden.length).toBeGreaterThan(0);
        expect(withheld).toEqual([]);

        const entries = getAgentCapabilityCatalog(getAgentProtocolManifest()).entries;
        const commandEntries = entries.filter(({ id }) => id.startsWith('command:'));
        const commandEntryNames = commandEntries.map(({ name }) => name);

        expect(commandEntryNames.filter((name) => hidden.includes(name as never))).toEqual([]);
        expect(commandEntryNames.filter((name) => withheld.includes(name as never))).toEqual([]);
        expect(commandEntryNames).toEqual(visible);
        expect(commandEntries.every(({ availability }) => availability === 'available')).toBe(true);
    });
});
