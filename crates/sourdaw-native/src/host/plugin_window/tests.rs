use super::testing::DedicatedUiWindowHost;
use super::*;
use std::sync::mpsc;
use std::time::Duration;

/// Whether every character in a window label is inside the label charset
/// (ASCII alphanumeric, `-`, `/`, `:`, `_`). Test-only: it is what a
/// consumer of [`plugin_editor_window_label`] can rely on, not a runtime gate.
#[cfg(test)]
fn is_valid_window_label(label: &str) -> bool {
    label
        .chars()
        .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '/' | ':' | '_'))
}

/// The ordering the plugin depends on: by the time the resize call returns,
/// the shell has already applied it. A resize that was merely posted would
/// let the plugin lay itself out against the size it had before it asked.
///
/// The applied work takes a moment on purpose — an implementation that
/// handed the resize to another thread and returned would come back with the
/// answer still in flight, and this is what makes that difference visible
/// rather than a coin flip.
#[test]
fn a_resize_is_applied_before_the_call_that_asked_for_it_returns() {
    let ui = DedicatedUiWindowHost::start();
    let (applied, was_applied) = mpsc::sync_channel(1);
    let ui_thread = ui.thread_id;

    apply_editor_size_on_ui_thread(&ui, move || {
        std::thread::sleep(Duration::from_millis(20));
        let _ = applied.send(std::thread::current().id());
    });

    let ran_on = was_applied
        .try_recv()
        .expect("the resize must have been applied by the time the call returned");
    assert_eq!(
        ran_on, ui_thread,
        "the resize must be applied on the thread that owns the window"
    );
}

#[test]
fn an_instance_id_and_an_opening_map_to_one_stable_window_label() {
    assert_eq!(
        plugin_editor_window_label("com.vendor.plugin:3", 12),
        "plugin-com-dvendor-dplugin-c3:12"
    );
}

/// The whole point of the sequence: the shell reports a close by echoing the
/// label it was given, and a reopened editor must not answer to the label of
/// the window it replaced.
#[test]
fn reopening_one_instances_editor_produces_a_label_the_previous_opening_does_not_share() {
    let instance_id = "com.vendor.plugin:3";

    assert_ne!(
        plugin_editor_window_label(instance_id, 1),
        plugin_editor_window_label(instance_id, 2)
    );
}

/// `:` separates the two parts and the escaping never emits one, which is
/// what lets the label be split back into the pair that built it. Asserted
/// through the split rather than by comparing two labels: ids and sequences
/// that differ produce labels that differ anyway, so a comparison passes
/// with the colon escaping deleted.
#[test]
fn a_label_splits_at_its_one_separator_back_into_the_opening_that_built_it() {
    let label = plugin_editor_window_label("a:1", 2);

    let mut parts = label.split(':');
    let escaped_id = parts.next().expect("label has an id part");
    let sequence = parts.next().expect("label has a sequence part");

    assert_eq!(parts.next(), None, "the separator appears exactly once");
    assert_eq!(
        escaped_id, "plugin-a-c1",
        "the colon in the id is escaped, so it cannot read as the separator"
    );
    assert_eq!(sequence, "2");
}

#[test]
fn no_two_claimed_openings_share_a_sequence() {
    let first = next_editor_open_sequence();
    let second = next_editor_open_sequence();

    assert_ne!(first, second);
}

/// A flat `.`/`:` -> `-` substitution collapses these three ids onto the
/// same label, which is exactly the defect this encoding fixes: the
/// second instance's editor either refuses to open ("already open") or
/// close/destroy targets the wrong window. The escaping must keep them
/// distinct.
#[test]
fn ids_that_collided_under_the_old_flat_substitution_now_get_distinct_labels() {
    let dot = plugin_editor_window_label("a.b", 1);
    let colon = plugin_editor_window_label("a:b", 1);
    let dash = plugin_editor_window_label("a-b", 1);

    assert_ne!(dot, colon);
    assert_ne!(dot, dash);
    assert_ne!(colon, dash);
}

/// One opening's label is recomputable, which is what lets the open path
/// build it once and every later path compare against the recorded copy.
#[test]
fn the_same_instance_id_and_opening_always_recompute_the_same_label() {
    let instance_id = "com.vendor.plugin:7";

    assert_eq!(
        plugin_editor_window_label(instance_id, 4),
        plugin_editor_window_label(instance_id, 4)
    );
}

/// Instance ids are lossy-decoded from a vendor CLAP descriptor id and are
/// not restricted to the label charset — a space, arbitrary punctuation,
/// or `U+FFFD` from invalid UTF-8 can all appear. Every one of them must
/// still produce a valid, distinct label rather than a window-creation
/// failure or a collision.
#[test]
fn ids_with_characters_outside_the_label_charset_still_get_valid_distinct_labels() {
    let space = plugin_editor_window_label("vendor plugin 1", 1);
    let punctuation = plugin_editor_window_label("vendor!plugin#1", 1);
    let replacement_char = plugin_editor_window_label("vendor\u{FFFD}plugin1", 1);
    let non_ascii = plugin_editor_window_label("vendor\u{1F4A9}plugin1", 1);

    for label in [&space, &punctuation, &replacement_char, &non_ascii] {
        assert!(is_valid_window_label(label), "invalid label: {label}");
    }
    assert_ne!(space, punctuation);
    assert_ne!(space, replacement_char);
    assert_ne!(space, non_ascii);
    assert_ne!(punctuation, replacement_char);
    assert_ne!(punctuation, non_ascii);
    assert_ne!(replacement_char, non_ascii);
}

/// The editor window is owned by the DAW window on every platform the shell
/// parents on, and that ownership is what keeps it above the DAW. Stacking
/// `always_on_top` on it is what put plugin editors above unrelated apps.
#[test]
fn a_parented_editor_window_does_not_also_float_above_every_application() {
    assert!(!plugin_editor_needs_always_on_top(true));
}

/// With no parent the flag is the only thing keeping the editor reachable
/// above the DAW, so it stays.
#[test]
fn an_unparented_editor_window_keeps_the_always_on_top_fallback() {
    assert!(plugin_editor_needs_always_on_top(false));
}

/// The byte buffer is the handle's memory representation, so the read
/// must be native-endian and exactly the platform's width.
#[test]
fn a_native_handle_round_trips_through_its_byte_representation() {
    #[cfg(target_os = "linux")]
    let (bytes, handle) = (0xe1b2_c3d4_u32.to_ne_bytes(), 0xe1b2_c3d4_usize);
    #[cfg(not(target_os = "linux"))]
    let (bytes, handle) = (0x7ffe_e1b2_c3d4_usize.to_ne_bytes(), 0x7ffe_e1b2_c3d4_usize);

    assert_eq!(native_handle_from_bytes(&bytes), Ok(handle));
}

#[cfg(all(target_os = "linux", target_pointer_width = "64"))]
#[test]
fn a_pointer_sized_buffer_is_refused_on_linux() {
    let refusal = native_handle_from_bytes(&[1; 8]);

    assert_eq!(
        refusal,
        Err(PluginWindowError::HandleLength {
            expected: 4,
            actual: 8
        })
    );
    assert_eq!(
        refusal.unwrap_err().to_string(),
        "Native window handle must be 4 bytes, got 8"
    );
}

#[cfg(all(
    any(target_os = "macos", target_os = "windows"),
    target_pointer_width = "64"
))]
#[test]
fn four_bytes_are_refused_where_the_handle_is_a_pointer() {
    let refusal = native_handle_from_bytes(&[1, 2, 3, 4]);

    assert_eq!(
        refusal,
        Err(PluginWindowError::HandleLength {
            expected: 8,
            actual: 4
        })
    );
    assert_eq!(
        refusal.unwrap_err().to_string(),
        "Native window handle must be 8 bytes, got 4"
    );
}

/// A truncated or padded buffer is a corrupt handle, and handing it to a
/// plugin is a crash in the plugin — refusal is the only safe answer.
#[test]
fn an_empty_or_oversized_buffer_is_refused() {
    assert!(native_handle_from_bytes(&[0; 16]).is_err());
    assert!(native_handle_from_bytes(&[]).is_err());
}

#[test]
fn a_platform_refusal_reads_as_what_the_host_cannot_do() {
    assert_eq!(
        PluginWindowError::UnsupportedPlatform.to_string(),
        "Unsupported platform for plugin GUI"
    );
    assert_eq!(
        PluginWindowError::NoWindowServer.to_string(),
        "This host cannot create plugin editor windows"
    );
}
