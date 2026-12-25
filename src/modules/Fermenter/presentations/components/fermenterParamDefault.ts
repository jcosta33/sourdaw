import { FERMENTER_PARAMS } from '../../models/FermenterParams';

/** Where a knob returns to on a reset, from the parameter's one definition. */
export function fermenterParamDefault(paramId: string): number {
    const param = FERMENTER_PARAMS.find((entry) => entry.id === paramId);
    if (!param) {
        throw new Error(`Fermenter has no parameter "${paramId}"`);
    }
    return param.default;
}
