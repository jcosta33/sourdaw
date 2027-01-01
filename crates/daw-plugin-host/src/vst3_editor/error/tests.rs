use super::*;

/// A session refusal names the plugin after the session's own reason, the
/// text the renderer shows when an editor cannot open.
#[test]
fn a_session_refusal_names_the_plugin_after_the_reason() {
    let refusal = EditorError::SessionRefused {
        refusal: "no embedding",
        plugin_name: "Reverb".to_string(),
    };

    assert_eq!(refusal.to_string(), "no embedding ('Reverb')");
    assert_eq!(
        EditorError::NoEditor {
            plugin_name: "Reverb".to_string()
        }
        .to_string(),
        "[VST3] 'Reverb' offers no editor"
    );
}
