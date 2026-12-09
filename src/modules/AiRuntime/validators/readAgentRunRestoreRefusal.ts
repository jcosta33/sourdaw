import { type AgentRun } from '../models/AgentRun';

import { field } from './readAgentRunFieldBoundRefusal';
import { type AgentRunPlanBoundRefusal } from './readAgentRunPlanBoundRefusal';

function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

/**
 * Whether everything `source` holds is still held by what the reader read: a value stays present,
 * every list keeps its length and every record keeps each field it had. The reader rewrites some
 * scalars it derives (a pending effect's recovery policy), which loses nothing and is not compared.
 */
function survivesRestore(source: unknown, restored: unknown): boolean {
    if (source === undefined || source === null) {
        return true;
    }
    if (!isObject(source)) {
        return restored !== null && restored !== undefined && !isObject(restored);
    }
    if (!isObject(restored) || Array.isArray(source) !== Array.isArray(restored)) {
        return false;
    }
    if (Array.isArray(source) && Array.isArray(restored)) {
        return (
            source.length === restored.length && source.every((entry, index) => survivesRestore(entry, restored[index]))
        );
    }
    return Object.keys(source).every((key) => survivesRestore(source[key], restored[key]));
}

/**
 * Whether the restore reader keeps all of `run`, given what it read (`restored`, `null` when it
 * dropped the run whole). A dropped run is named `run`; a field the reader dropped or emptied is
 * named by its run field. `null` admits the run.
 */
export function readAgentRunRestoreRefusal(run: AgentRun, restored: AgentRun | null): AgentRunPlanBoundRefusal | null {
    if (restored === null) {
        return { status: 'refused', reason: 'restore-shape', collection: 'run', bound: 0 };
    }
    const source: Record<string, unknown> = run;
    const read: Record<string, unknown> = restored;
    const dropped = Object.keys(source).find((key) => !survivesRestore(source[key], read[key]));
    if (dropped === undefined) {
        return null;
    }
    return { status: 'refused', reason: 'restore-shape', collection: field(dropped), bound: 0 };
}
