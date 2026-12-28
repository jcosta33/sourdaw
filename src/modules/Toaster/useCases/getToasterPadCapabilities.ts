import { type PadState, type ToasterKit } from '../models/ToasterKit';

import { resolveToasterPadVoice } from './resolveToasterPadVoice';

type Capabilities = { tune: boolean; hit: boolean; tone: boolean; crunch: boolean; closedFmHit: boolean };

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

/** Describe what the selected pad's currently projected voice can change audibly. */
export function getToasterPadCapabilities(kit: ToasterKit, pad: PadState): Capabilities {
    const { id, authoredFm, cymbalSource, open, fmHat } = resolveToasterPadVoice(kit, pad);
    if (id === undefined) {
        return { tune: true, hit: true, tone: true, crunch: true, closedFmHit: false };
    }

    const shaped = kit.percussionShaping === true;
    const circuit = (id >= KICK_808 && id <= 28) || id === 32 || id === 33 || id === FM_KICK;
    return {
        closedFmHit: fmHat && open === false,
        tune: supportsTune(id, pad),
        hit: supportsHit(id, open, shaped),
        tone: supportsTone({ id, shaped, authoredFm, cymbalSource }),
        crunch: !circuit || kit.circuitCrunch === true,
    };
}
