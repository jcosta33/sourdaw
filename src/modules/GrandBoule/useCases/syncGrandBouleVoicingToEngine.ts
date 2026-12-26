import { type Store } from '#/infra/store/types';

import { type GrandBouleState } from '../stores/grandBouleStore';

import { type ResolvedGrandBouleEngine } from './resolveGrandBouleEngine';

type SyncGrandBouleVoicingToEngineInput = {
    engine: ResolvedGrandBouleEngine;
    store: Store<GrandBouleState>;
    sendNative: boolean;
};

/**
 * Push saved voicing to both carriers and temperament when the Worker is ready.
 */
export function syncGrandBouleVoicingToEngine(input: SyncGrandBouleVoicingToEngineInput): void {
    const state = input.store.value;
    if (state === null) {
        return;
    }
    if (input.engine.isReady()) {
        input.engine.setTemperament({ index: state.temperament });
    }
    input.engine.setPresetVoicing(state.parameters, input.sendNative);
}
