import { createStore } from '#/infra/store/createStore';
import { createPlainJsonLocalStorage } from '#/infra/store/storage/createPlainJsonLocalStorage';
import { type AppAction } from '#/utils/handlerContract';

import { type Macro, SKIPPED_RETIRED_MACRO_ACTION_TYPES } from '../models/Macro';

const STORAGE_KEY = 'sourdaw:macros';

// Caps mirror undoStore's MAX_UNDO_PERSIST discipline (§85.2): an unbounded
// macro list (or a macro that captured a runaway recording) would let one
// localStorage write grow without limit and eventually throw QuotaExceeded.
// Persist at most MAX_MACROS, each truncated to MAX_MACRO_ACTIONS actions.
const MAX_MACROS = 100;
const MAX_MACRO_ACTIONS = 500;
const RETIRED_MACRO_ACTION_TYPES = new Set(['restoreDsoSnapshot', 'stemSeparate']);

/** Trim the macro list for persistence: keep the most recent macros and cap each one's action count. */
function trimMacrosForPersist(macros: Macro[]): Macro[] {
    return macros.slice(-MAX_MACROS).map((macro) => {
        if (macro.actions.length > MAX_MACRO_ACTIONS) {
            return { ...macro, actions: macro.actions.slice(-MAX_MACRO_ACTIONS) };
        }
        return macro;
    });
}

export type MacroStoreState = {
    macros: Macro[];
    recording: boolean;
    currentRecording: AppAction[];
};

type UnknownRecord = {
    readonly [key: string]: unknown;
};

function isUnknownRecord(value: unknown): value is UnknownRecord {
    if (typeof value !== 'object' || value === null) {
        return false;
    }
    if (Array.isArray(value)) {
        return false;
    }
    return true;
}

function isPersistedActionRecord(value: unknown): value is UnknownRecord & { type: string } {
    return isUnknownRecord(value) && typeof value.type === 'string';
}

function hasPersistedActionShape(value: unknown): boolean {
    return isPersistedActionRecord(value) && !RETIRED_MACRO_ACTION_TYPES.has(value.type);
}

/** Shape-guard and decode a parsed entry as a `Macro`, stripping skipped retired actions (mirrors undoStore's defensive load). */
function decodeMacro(value: unknown): Macro | null {
    if (
        !isUnknownRecord(value) ||
        typeof value.id !== 'string' ||
        typeof value.name !== 'string' ||
        typeof value.createdAt !== 'number' ||
        !Number.isFinite(value.createdAt) ||
        !Array.isArray(value.actions) ||
        !value.actions.every(hasPersistedActionShape)
    ) {
        return null;
    }
    const actions = value.actions.filter(
        (action): action is AppAction =>
            isPersistedActionRecord(action) && !SKIPPED_RETIRED_MACRO_ACTION_TYPES.has(action.type)
    );
    return {
        id: value.id,
        name: value.name,
        createdAt: value.createdAt,
        actions,
    };
}

const macroStorage = createPlainJsonLocalStorage<Macro[]>({
    key: STORAGE_KEY,
    decode: (value) => {
        if (!Array.isArray(value)) {
            return null;
        }
        return value.map(decodeMacro).filter((macro): macro is Macro => macro !== null);
    },
});

export const macroStore = createStore<MacroStoreState>({
    initialData: { macros: macroStorage.get() ?? [], recording: false, currentRecording: [] },
});

// Coalesce persistence writes (mirrors undoStore §85.2): before this, every
// mutation — including each `currentRecording` push while recording — triggered
// an immediate full JSON.stringify(macros) + localStorage write, producing O(N)
// writes during a recording session. We now (1) skip writes while recording,
// since the persisted shape only covers `macros` (recording state is transient),
// and (2) defer the write to a microtask flush so successive committing
// mutations in the same turn produce exactly one serialize.
let flushScheduled = false;
macroStore.subscribe((value) => {
    if (!value || value.recording || flushScheduled) {
        return;
    }
    flushScheduled = true;
    queueMicrotask(() => {
        flushScheduled = false;
        const current = macroStore.value;
        if (!current || current.recording) {
            return;
        }
        try {
            macroStorage.set(trimMacrosForPersist(current.macros));
        } catch {
            // Storage full — silently degrade
        }
    });
});
