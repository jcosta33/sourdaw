import { useStoreSelector } from '#/infra/store/useStoreSelector';
import { shortcutStore, type ShortcutStoreState } from '#/modules/CommandInterface/stores';
import { formatShortcutCombo } from '#/modules/CommandInterface/useCases';

/** A shortcut as it is bound now, the user's own binding first. */
const readShortcut = (state: ShortcutStoreState | null, id: string): string | undefined => {
    const definition = state?.definitions.find((candidate) => candidate.id === id);
    const combo = (state?.customMappings[id] ?? definition?.defaultKeys)?.[0];
    if (combo === undefined) {
        return undefined;
    }
    return formatShortcutCombo(combo);
};

export const useShortcutLabel = (id: string): string | undefined =>
    useStoreSelector(shortcutStore, (state) => readShortcut(state, id));
