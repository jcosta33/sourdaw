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
import { groupSearchResults } from '../../useCases/groupSearchResults';
import { type CallableCommandEntry, searchCommandRegistry } from '../../useCases/searchCommandRegistry';
import { updateRecentCommandIds } from '../../useCases/updateRecentCommandIds';

/**
 * Aggregates all commands from the per-category command modules.
 *
 * To add a new command, add it to the relevant per-category command module.
 * The data shape lives in the command entry model, callable command ownership
 * in the search registry, and the pure search helpers in the command search
 * model.
 *
 * This module owns only the aggregation and a thin search wrapper bound to the
 * aggregated catalog. Re-exports the type and helpers for in-module consumers.
 */

export type CommandEntry = CallableCommandEntry;
export { discoverCommands, groupSearchResults, updateRecentCommandIds };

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
