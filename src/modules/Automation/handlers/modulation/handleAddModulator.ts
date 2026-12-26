import { createHandler } from '#/utils/createHandler';
import { type AppAction } from '#/utils/handlerContract';

import { type Modulator } from '../../models/Modulator';
import { modulationStore } from '../../stores/modulationStore';
import { addModulator } from '../../useCases/modulation/addModulator';

import { cloneModulatorSnapshot, projectModulatorState } from './modulationConflictGuards';

type AddModulatorAction = Extract<AppAction, { type: 'addModulator' }>;

// Mirror of handleAddMarker's ensureMarkerId: the inverse needs the new
// modulator's id before execute runs, so describe mints it onto the payload
// and execute reuses it (describe always runs before execute).
function ensureModulatorId(action: AddModulatorAction): string {
    if (action.payload.modulatorId) {
        return action.payload.modulatorId;
    }
    const modulatorId = `mod-${action.payload.modulator.kind}-${crypto.randomUUID()}`;
    action.payload.modulatorId = modulatorId;
    return modulatorId;
}

/** The contract's snapshot shape freezes a step modulator's steps for replay
 *  safety; the model holds a mutable array, so thaw rebuilds it with explicit
 *  keys and a fresh steps array. */
function thawModulator(snapshot: AddModulatorAction['payload']['modulator']): Omit<Modulator, 'id'> {
    let config: Modulator['config'];
    if (snapshot.config.kind === 'step') {
        config = {
            kind: snapshot.config.kind,
            steps: Array.from(snapshot.config.steps),
            rate: snapshot.config.rate,
            smooth: snapshot.config.smooth,
        };
    } else {
        config = snapshot.config;
    }
    return {
        name: snapshot.name,
        trackId: snapshot.trackId,
        kind: snapshot.kind,
        config,
        mappings: Array.from(snapshot.mappings),
        enabled: snapshot.enabled,
    };
}

function findAddModulatorRefusal(modulator: AddModulatorAction['payload']['modulator']): string | null {
    if (modulator.config.kind !== modulator.kind) {
        return `Modulator kind mismatch: modulator.kind="${modulator.kind}" but config.kind="${modulator.config.kind}".`;
    }
    if (modulator.trackId === '') {
        return 'Modulator trackId must not be empty.';
    }
    return null;
}

export const handleAddModulator = createHandler<'addModulator'>({
    canReportConflict: true,
    canReapplyAfterDivergence: (action) => action.payload.modulatorId !== undefined,
    validate: (action, context) => {
        if (findAddModulatorRefusal(action.payload.modulator) !== null) {
            return false;
        }
        if (action.payload.modulatorId === undefined) {
            return true;
        }
        return projectModulatorState(action.payload.modulatorId, context) === undefined;
    },
    execute: (action) => {
        const refusal = findAddModulatorRefusal(action.payload.modulator);
        if (refusal) {
            return { status: 'conflict', reason: refusal };
        }
        const modulatorId = ensureModulatorId(action);
        if (modulationStore.value?.modulators.some((candidate) => candidate.id === modulatorId)) {
            return { status: 'conflict' };
        }
        addModulator(thawModulator(action.payload.modulator), modulatorId);
        return { status: 'written' };
    },
    describe: (action) => {
        const modulatorId = ensureModulatorId(action);
        return {
            label: `Add ${action.payload.modulator.kind} modulator "${action.payload.modulator.name}"`,
            inverseAction: {
                type: 'removeModulator',
                payload: {
                    modulatorId,
                    expectedModulator: cloneModulatorSnapshot(modulatorId, action.payload.modulator),
                },
            },
        };
    },
    undoable: true,
});
