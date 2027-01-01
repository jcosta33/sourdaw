use super::super::*;
use daw_engine::timeline::DeviceKind;
use daw_plugin_host::scanner::ScannedPlugin;

fn scanned_plugin_with_category(category: &str) -> ScannedPlugin {
    ScannedPlugin {
        id: "scanned-instance".to_string(),
        name: "Scanned Plugin".to_string(),
        vendor: "Vendor".to_string(),
        format: "clap".to_string(),
        category: category.to_string(),
        path: "/plugins/scanned-instance.clap".to_string(),
        version: "1.0.0".to_string(),
        descriptor_id: "com.sourdaw.scanned-instance".to_string(),
        num_inputs: 2,
        num_outputs: 2,
        num_parameters: 0,
        has_custom_ui: false,
        parameters: None,
        parameter_metadata_reason: None,
        capability_metadata_reason: None,
    }
}

/// The browser's `"instrument"` category is the one scan answer that must
/// splice as a generator: nothing else in `from_scanned` reads it, so a
/// dropped mapping here would leave every instrument replacing its strip's
/// signal instead of joining it.
#[test]
fn an_instrument_registry_entry_splices_as_a_generator() {
    let entry =
        PluginRegistryEntry::from_scanned(&scanned_plugin_with_category("instrument"), None);

    assert_eq!(entry.chain_kind, DeviceKind::Generator);
}

/// Every category besides `"instrument"` — a plain effect, a specific
/// effect type, and the empty string a scan that read no category leaves
/// behind — must default to `Effect`, or a chain would splice something
/// other than an instrument as if it produced signal of its own.
#[test]
fn an_effect_registry_entry_splices_as_an_effect() {
    for category in ["effect", "reverb", ""] {
        let entry =
            PluginRegistryEntry::from_scanned(&scanned_plugin_with_category(category), None);

        assert_eq!(
            entry.chain_kind,
            DeviceKind::Effect,
            "category '{category}' must not splice as a generator"
        );
    }
}
