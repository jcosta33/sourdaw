import { type PadState, type ToasterKit } from '../models/ToasterKit';

import { getToasterEngineId } from './toasterEngineMap';

// Pad::set_param truncates legacy IDs, while the three newest IDs require exact values.
function normalizeEngineOverride(value: number): number {
    value = Math.fround(value);
    const id = Math.max(0, Math.trunc(value));
    if (id <= 33) {
        return id;
    }
    if (value === 34 || value === 35 || value === 36) {
        return value;
    }
    return 0;
}

function getEffectiveEngine(
    kit: ToasterKit,
    pad: PadState
): { id: number | undefined; authoredFm: boolean; cymbalSource: boolean } {
    let id = getToasterEngineId(pad.engineType, kit.modalVoicing);
    let authoredFm = false;
    let cymbalSource = false;
    // Projection sends engineParams in authored order. An engine_type write resets
    // the engine-specific parameters which precede it.
    for (const [name, value] of Object.entries(pad.engineParams)) {
        if (!Number.isFinite(value)) {
            continue;
        }
        if (name === 'engine_type') {
            id = normalizeEngineOverride(value);
            authoredFm = false;
            cymbalSource = false;
        } else if (name === 'mod_amount') {
            authoredFm = true;
        } else if (name === 'cymbal_source') {
            cymbalSource = Math.fround(value) === 1;
        }
    }
    return { id, authoredFm, cymbalSource };
}

function getHatArticulation(pad: PadState): boolean | undefined {
    const openOverride = pad.engineParams.open;
    let open: boolean | undefined;
    if (typeof openOverride === 'number' && Number.isFinite(openOverride)) {
        open = Math.fround(openOverride) > 0.5;
    } else if (pad.engineType === 'hihat-open' || pad.engineType === 'hihat-fm-open') {
        open = true;
    } else if (pad.engineType === 'hihat-closed' || pad.engineType === 'hihat-fm-closed') {
        open = false;
    } else if (pad.engineType === 'hihat-909' && openOverride === undefined) {
        open = false;
    }
    // An overridden hat without an open write can inherit the slot's previous articulation.
    // Keep Hit available when that state is unknown.
    return open;
}

export function resolveToasterPadVoice(kit: ToasterKit, pad: PadState) {
    const engine = getEffectiveEngine(kit, pad);
    return { ...engine, open: getHatArticulation(pad), fmHat: engine.id === 2 };
}
