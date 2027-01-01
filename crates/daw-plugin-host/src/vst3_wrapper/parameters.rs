//! Parameter enumeration and controller-provided text.

use super::*;

/// The ids of every parameter the controller marks read-only, hidden or not,
/// in ascending order: the readouts a processor reports and nobody edits.
pub(super) fn read_only_parameter_ids(controller: &ComPtr<IEditController>) -> Vec<ParamID> {
    // SAFETY: live, initialised controller.
    let count = unsafe { controller.getParameterCount() };
    let mut ids: Vec<ParamID> = (0..count)
        .filter_map(|index| {
            // SAFETY: `ParameterInfo` is a plain C struct of integers, floats and
            // UTF-16 arrays, for which all-zero bytes are a valid value.
            let mut info: ParameterInfo = unsafe { std::mem::zeroed() };
            // SAFETY: live, initialised controller; `info` is a local the plugin
            // writes for the call's duration only.
            if unsafe { controller.getParameterInfo(index, &mut info) } != kResultOk {
                return None;
            }
            (info.flags & ParameterFlags_::kIsReadOnly != 0).then_some(info.id)
        })
        .collect();
    ids.sort_unstable();
    ids
}

/// Read a controller's parameter list in the seam's vocabulary.
///
/// VST3 parameters are always normalised to 0..1, so the range reported here is
/// the format's own rather than a rescaling this host invented. Hidden
/// parameters are omitted: the format marks them as not for a user to see, and a
/// generic editor that shows them is showing the plugin's internals.
///
/// Free function because the scanner reads the same list from an instance it
/// never activates.
pub fn read_parameters(controller: &ComPtr<IEditController>) -> Vec<PluginParameter> {
    // SAFETY: control path only; the `ComPtr` holds a reference on a live,
    // initialised controller.
    let count = unsafe { controller.getParameterCount() };
    (0..count)
        .filter_map(|index| {
            // SAFETY: `ParameterInfo` is a plain C struct of integers, floats and
            // UTF-16 arrays, for which all-zero bytes are a valid value.
            let mut info: ParameterInfo = unsafe { std::mem::zeroed() };
            // SAFETY: live, initialised controller; `info` is a local the plugin
            // writes for the call's duration only.
            if unsafe { controller.getParameterInfo(index, &mut info) } != kResultOk {
                return None;
            }
            if info.flags & ParameterFlags_::kIsHidden != 0 {
                return None;
            }
            // SAFETY: live, initialised controller; `info.id` is an id the
            // controller itself just reported.
            let value = unsafe { controller.getParamNormalized(info.id) };
            Some(PluginParameter {
                id: info.id,
                name: read_string128(&info.title),
                value,
                default_value: info.defaultNormalizedValue,
                min_value: 0.0,
                max_value: 1.0,
                unit: non_empty(read_string128(&info.units)),
                is_automatable: info.flags & ParameterFlags_::kCanAutomate != 0
                    && info.flags & ParameterFlags_::kIsReadOnly == 0,
                // Text is a controller callback per parameter; the caller asks
                // for it through `read_parameter_text`, outside whatever gate
                // holds this enumeration.
                display_text: None,
                step_count: info.stepCount.max(0) as u32,
                is_list: info.flags & ParameterFlags_::kIsList != 0,
                is_read_only: info.flags & ParameterFlags_::kIsReadOnly != 0,
            })
        })
        .collect()
}

/// The controller's own text for a normalised value of one parameter, or
/// `None` when it refuses or answers an empty string.
pub fn read_parameter_text(
    controller: &ComPtr<IEditController>,
    id: ParamID,
    value: ParamValue,
) -> Option<String> {
    let mut text: String128 = [0; 128];
    // SAFETY: control path only; live, initialised controller, and `text` is a
    // local the plugin writes for the call's duration only.
    let result = unsafe { controller.getParamStringByValue(id, value, &mut text) };
    if result != kResultOk {
        return None;
    }
    non_empty(read_string128(&text))
}
