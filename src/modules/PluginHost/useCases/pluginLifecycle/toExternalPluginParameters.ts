import { type PluginParameter } from '../../repositories/pluginBridge/types';
import { type ExternalPluginParameter } from '../../stores/externalPluginParameterStore';

/** The wire sends a non-finite `f64` as `null`; the read contract spells it as the number it was. */
function resolveWireNumber(value: number | null): number {
    return value ?? Number.NaN;
}

/**
 * Translate the native host's snake_case parameter DTO into the camelCase read
 * contract other modules see, keeping the wire shape inside the bridge.
 */
export function toExternalPluginParameters(parameters: readonly PluginParameter[]): ExternalPluginParameter[] {
    return parameters.map((parameter) => ({
        id: parameter.id,
        name: parameter.name,
        value: resolveWireNumber(parameter.value),
        defaultValue: resolveWireNumber(parameter.default_value),
        minValue: resolveWireNumber(parameter.min_value),
        maxValue: resolveWireNumber(parameter.max_value),
        // The wire reports an absent unit as `null`; the read contract spells
        // "no unit" as the empty string, which is what a unitless builtin
        // parameter already carries and what a label renders as nothing.
        unit: parameter.unit ?? '',
        isAutomatable: parameter.is_automatable,
        displayText: parameter.display_text,
        stepCount: parameter.step_count,
        isList: parameter.is_list,
        isReadOnly: parameter.is_read_only,
    }));
}
