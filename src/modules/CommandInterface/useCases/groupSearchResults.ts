import { type CommandDiscoveryGroup, groupSearchResults as groupCommandSearchResults } from '../models/CommandSearch';

import { type CallableCommandEntry } from './searchCommandRegistry';

export function groupSearchResults(results: CallableCommandEntry[]): CommandDiscoveryGroup<CallableCommandEntry>[] {
    return groupCommandSearchResults(results);
}
