import { type WorkspaceState } from '../../../models/WorkspaceState';
import { getWorkspaceState } from '../../../repositories/getWorkspaceState';
import { updateWorkspaceState } from '../../../repositories/updateWorkspaceState';

const SHOWN_FIELDS = {
    inserts: 'mixerInsertsShown',
    sends: 'mixerSendsShown',
    routing: 'mixerRoutingShown',
} as const satisfies Record<string, keyof WorkspaceState>;

/** Show or hide one of the sections beside the mixer strips. */
export function toggleMixerSection(section: keyof typeof SHOWN_FIELDS): void {
    const current = getWorkspaceState();
    if (!current) {
        return;
    }
    const field = SHOWN_FIELDS[section];
    updateWorkspaceState({ [field]: !current[field] });
}
