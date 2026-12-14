import { type PadState, type ToasterKit } from '../models/ToasterKit';

import { getToasterEngineId } from './toasterEngineMap';

type Capabilities = { tune: boolean; hit: boolean; tone: boolean; crunch: boolean; closedFmHit: boolean };

const FM_HAT = 2;
const LEGACY_CLAP = 3;
const KICK_808 = 13;
const KICK_909 = 14;
const SNARE_808 = 15;
const HAT_808 = 16;
const HAT_909 = 17;
const CLAPS = [18, 19];
const TOMS_808 = [20, 21, 22];
const COWBELL_808 = 23;
const CLAVE_808 = 24;
const RIM_808 = 25;
const MARACAS_808 = 26;
const CR78_DRUM = 27;
const CR78 = [CR78_DRUM, 28];
const FM_PERC = 8;
const FM_KICK = 36;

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

function supportsHit(id: number, open: boolean | undefined, shaped: boolean): boolean {
    if (id === HAT_808 || id === HAT_909) {
        return open !== false;
    }
    if (id === COWBELL_808) {
        return false;
    }
    if (id === CLAVE_808 || id === RIM_808) {
        return shaped;
    }
    return true;
}

function supportsTone({
    id,
    shaped,
    authoredFm,
    cymbalSource,
}: {
    id: number;
    shaped: boolean;
    authoredFm: boolean;
    cymbalSource: boolean;
}): boolean {
    if (id === HAT_909) {
        return cymbalSource;
    }
    if ([KICK_909, ...CLAPS, ...TOMS_808, COWBELL_808, MARACAS_808, ...CR78].includes(id)) {
        return false;
    }
    if (id === CLAVE_808 || id === RIM_808) {
        return shaped;
    }
    if ((id === FM_PERC || id === FM_KICK) && authoredFm) {
        return shaped;
    }
    return true;
}

function supportsTune(id: number, pad: PadState): boolean {
    if ([LEGACY_CLAP, SNARE_808, ...CLAPS, CLAVE_808, RIM_808, MARACAS_808, CR78_DRUM].includes(id)) {
        return false;
    }
    if ([KICK_808, ...TOMS_808].includes(id)) {
        return pad.engineParams.resonator_tuning === 1;
    }
    return true;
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

/** Describe what the selected pad's currently projected voice can change audibly. */
export function getToasterPadCapabilities(kit: ToasterKit, pad: PadState): Capabilities {
    const { id, authoredFm, cymbalSource } = getEffectiveEngine(kit, pad);
    if (id === undefined) {
        return { tune: true, hit: true, tone: true, crunch: true, closedFmHit: false };
    }

    const shaped = kit.percussionShaping === true;
    const open = getHatArticulation(pad);
    const circuit = (id >= KICK_808 && id <= 28) || id === 32 || id === 33 || id === FM_KICK;
    return {
        closedFmHit: id === FM_HAT && open === false,
        tune: supportsTune(id, pad),
        hit: supportsHit(id, open, shaped),
        tone: supportsTone({ id, shaped, authoredFm, cymbalSource }),
        crunch: !circuit || kit.circuitCrunch === true,
    };
}
