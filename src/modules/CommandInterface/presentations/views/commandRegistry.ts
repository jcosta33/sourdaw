import { aiCommands } from '../../useCases/commands/AiCommands';
import { automationCommands } from '../../useCases/commands/AutomationCommands';
import { clipCommands } from '../../useCases/commands/ClipCommands';
import { editCommands } from '../../useCases/commands/EditCommands';
import { elasticCommands } from '../../useCases/commands/ElasticCommands';
import { helpCommands } from '../../useCases/commands/HelpCommands';
import { midiCommands } from '../../useCases/commands/MidiCommands';
import { miscCommands } from '../../useCases/commands/MiscCommands';
import { projectCommands } from '../../useCases/commands/ProjectCommands';
import { trackCommands } from '../../useCases/commands/TrackCommands';
import { transportCommands } from '../../useCases/commands/TransportCommands';
import { viewCommands } from '../../useCases/commands/ViewCommands';
import { discoverCommands } from '../../useCases/discoverCommands';
import { type CallableCommandEntry, searchCommandRegistry } from '../../useCases/searchCommandRegistry';
import { updateRecentCommandIds } from '../../useCases/updateRecentCommandIds';

/**
 * Command registry — aggregates all commands from per-category sub-files.
 *
 * To add a new command: find the relevant sub-file in
 * `../../useCases/commands/` and add it there. The data shape lives in
 * `../../models/CommandEntry.ts`; callable command ownership lives in
 * `../../useCases/searchCommandRegistry.ts`. Pure search helpers
 * (`fuzzyMatch`, `searchCommands`) live in `../../models/CommandSearch.ts`.
 *
 * This file owns only the aggregation and a thin search wrapper bound to the
 * aggregated catalog. Re-exports the type and helpers so existing in-module
 * consumers (e.g. CommandPalette.tsx) keep working.
 */

// ── Re-exports for in-module consumers ────────────────────────────────────

export type CommandEntry = CallableCommandEntry;
export { discoverCommands, updateRecentCommandIds };

// ── Aggregated registry ────────────────────────────────────────────────────

export const commandRegistry: CallableCommandEntry[] = [
    ...transportCommands,
    ...editCommands,
    ...trackCommands,
    ...clipCommands,
    ...midiCommands,
    ...aiCommands,
    ...automationCommands,
    ...projectCommands,
    ...viewCommands,
    ...miscCommands,
    ...elasticCommands,
    ...helpCommands,
];

/** Search the aggregated catalog. */
export function searchCommands(query: string): CallableCommandEntry[] {
    return searchCommandRegistry({ registry: commandRegistry, query });
}
