//! Bundle and factory metadata queries and formatting helpers.

use super::*;

/// The bundle's own name, for a plugin whose factory lists no name for the class.
pub(super) fn bundle_name(bundle_path: &Path) -> &str {
    bundle_path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("VST3 Plugin")
}

/// The name the factory gives a class, when it lists one with this CID.
pub fn class_name(factory: &ComPtr<IPluginFactory>, class_id: &TUID) -> Option<String> {
    // SAFETY: the `ComPtr` holds a reference on a live factory.
    let count = unsafe { factory.countClasses() };
    for index in 0..count {
        // SAFETY: `PClassInfo` is a plain C struct of byte arrays and an
        // integer, for which all-zero bytes are a valid value.
        let mut info: vst3::Steinberg::PClassInfo = unsafe { std::mem::zeroed() };
        // SAFETY: live factory; `info` is a local the plugin writes for the
        // call's duration only.
        if unsafe { factory.getClassInfo(index, &mut info) } != kResultOk {
            continue;
        }
        if same_class_id(&info.cid, class_id) {
            return non_empty(read_char8(&info.name));
        }
    }
    None
}

/// Whether the factory calls this class an instrument.
///
/// Read from `getClassInfo2`, which is where VST3 keeps sub-categories, and
/// mapped by the same function the scanner categorises with — so the browser and
/// the audio path cannot disagree about what a plugin is. A factory too old to
/// answer `IPluginFactory2`, or one listing no sub-categories, is not an
/// instrument: the same default the scanner falls back to.
pub fn class_is_instrument(factory: &ComPtr<IPluginFactory>, class_id: &TUID) -> bool {
    let Some(factory2) = factory.cast::<IPluginFactory2>() else {
        return false;
    };
    // SAFETY: `factory2` is a live reference `queryInterface` just returned.
    let count = unsafe { factory2.countClasses() };
    for index in 0..count {
        // SAFETY: `PClassInfo2` is a plain C struct of byte arrays and integers,
        // for which all-zero bytes are a valid value.
        let mut info: vst3::Steinberg::PClassInfo2 = unsafe { std::mem::zeroed() };
        // SAFETY: live factory; `info` is a local the plugin writes for the
        // call's duration only.
        if unsafe { factory2.getClassInfo2(index, &mut info) } != kResultOk {
            continue;
        }
        if !same_class_id(&info.cid, class_id) {
            continue;
        }
        let sub_categories = split_sub_categories(&read_char8(&info.subCategories));
        return category_from_vst3_sub_categories(&sub_categories) == "instrument";
    }
    false
}

/// Whether the factory itself lists this class.
///
/// Separate from `class_name`, which answers `None` for a class the factory does
/// list under an empty name. The two questions only look alike: a bundle whose
/// class-description metadata advertises a CID its factory does not implement is
/// either stale metadata or a description of someone else's plugin, and asking
/// such a factory to instantiate that CID is handing untrusted bytes to a
/// loader.
pub fn factory_declares_class(factory: &ComPtr<IPluginFactory>, class_id: &TUID) -> bool {
    // SAFETY: the `ComPtr` holds a reference on a live factory.
    let count = unsafe { factory.countClasses() };
    (0..count).any(|index| {
        // SAFETY: `PClassInfo` is a plain C struct of byte arrays and an
        // integer, for which all-zero bytes are a valid value.
        let mut info: vst3::Steinberg::PClassInfo = unsafe { std::mem::zeroed() };
        // SAFETY: live factory; `info` is a local the plugin writes for the
        // call's duration only.
        (unsafe { factory.getClassInfo(index, &mut info) }) == kResultOk
            && same_class_id(&info.cid, class_id)
    })
}

fn read_char8(value: &[std::ffi::c_char]) -> String {
    let bytes: Vec<u8> = value
        .iter()
        .take_while(|byte| **byte != 0)
        .map(|byte| *byte as u8)
        .collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

pub(super) fn non_empty(value: String) -> Option<String> {
    (!value.trim().is_empty()).then_some(value)
}
