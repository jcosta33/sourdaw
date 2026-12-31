import { type CrustPatch, DEFAULT_CRUST_PATCH } from '../../models/CrustPatch';
import { styleFromAlgorithm } from '../../useCases/crustParamBridge/styleFromAlgorithm';

/** Whether a setting on the Routing view sits away from its default, so the Routing tab's lamp is on. */
export function crustRoutingDiffersFromDefault(patch: CrustPatch): boolean {
    const style = styleFromAlgorithm(patch.algorithm);
    const styleDiffers = style === 'punchy' || style === 'loud';
    const bandsDiffer = patch.multiBand !== DEFAULT_CRUST_PATCH.multiBand;
    const stereoDiffers = patch.stereoMode !== DEFAULT_CRUST_PATCH.stereoMode;
    const ditherDiffers = patch.dither !== DEFAULT_CRUST_PATCH.dither;

    return styleDiffers || bandsDiffer || stereoDiffers || ditherDiffers;
}
