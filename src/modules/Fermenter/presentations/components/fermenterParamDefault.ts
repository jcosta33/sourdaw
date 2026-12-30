import { FERMENTER_PARAMS, type FermenterParamDef } from '../../models/FermenterParams';

/** The parameter's one definition: its travel, its scale and where it returns to on a reset. */
export function fermenterParamDef(paramId: string): FermenterParamDef {
    const param = FERMENTER_PARAMS.find((entry) => entry.id === paramId);
    if (!param) {
        throw new Error(`Fermenter has no parameter "${paramId}"`);
    }
    return param;
}

export function fermenterParamDefault(paramId: string): number {
    return fermenterParamDef(paramId).default;
}
