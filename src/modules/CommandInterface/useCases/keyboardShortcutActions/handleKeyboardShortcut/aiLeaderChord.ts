import { clipSelectionStore } from '#/modules/Arrangement/stores';
import { executeUserAppAction } from '#/modules/Command/useCases';

import type { KeyDescriptor } from './keyDescriptor';

const AI_LEADER_TIMEOUT_MS = 1500;

type AiLeaderState = {
    armedAt: number;
};

let aiLeaderState: AiLeaderState | null = null;

function armAiLeader(): void {
    aiLeaderState = { armedAt: performance.now() };
}

function disarmAiLeader(): void {
    aiLeaderState = null;
}

function isAiLeaderArmed(): boolean {
    if (!aiLeaderState) {
        return false;
    }
    if (performance.now() - aiLeaderState.armedAt > AI_LEADER_TIMEOUT_MS) {
        aiLeaderState = null;
        return false;
    }
    return true;
}

function dispatchAiChord(key: string): boolean {
    disarmAiLeader();
    const normalized = key.toLowerCase();
    switch (normalized) {
        case 'd':
            void executeUserAppAction({ type: 'generateDrumPattern', payload: { style: 'rock' } });
            return true;
        case 'm':
            void executeUserAppAction({ type: 'generateMelody', payload: { style: 'simple' } });
            return true;
        case 'c':
            void executeUserAppAction({ type: 'generateChordProgression', payload: { style: 'pop' } });
            return true;
        case 'b': {
            const selectedId = clipSelectionStore.value?.selectedClipId;
            if (!selectedId) {
                return true;
            }
            void executeUserAppAction({
                type: 'generateBassline',
                payload: { clipId: selectedId, style: 'root-fifth' },
            });
            return true;
        }
        default:
            return false;
    }
}

export const aiLeaderShortcut = {
    keydown(desc: KeyDescriptor): boolean {
        const { key, mod, shift, alt, repeat, keyTarget } = desc;

        // AI leader chord resolution — if `g` was pressed recently and this
        // keypress is a bare letter (no modifiers), consume it as the second
        // stroke of `g, <letter>`.
        if (isAiLeaderArmed() && !mod && !shift && !alt && !repeat && keyTarget === 'workspace' && key.length === 1) {
            if (dispatchAiChord(key)) {
                return true;
            }
            disarmAiLeader();
        }
        return false;
    },
    callbacks: {
        aiLeaderKey: () => {
            armAiLeader();
            return true;
        },
    },
};
