use super::super::*;
use super::support::*;
use crate::state::PluginWindowRecords;
use daw_plugin_host::AudioPlugin;
use std::cell::Cell;
use std::sync::Arc;

#[test]
fn publish_engine_gui_window_with_lifecycle_checks_rejects_before_publish() {
    let published = Cell::new(false);

    let result = publish_engine_gui_window_with_lifecycle_checks(
        || Err("Engine-owned plugin instance 'fixture' is unloading".to_string()),
        || {
            published.set(true);
            Ok(())
        },
    );

    assert_eq!(
        result,
        Err("Engine-owned plugin instance 'fixture' is unloading".to_string())
    );
    assert!(!published.get());
}

#[test]
fn publish_engine_gui_window_with_lifecycle_checks_rejects_after_publish() {
    let lifecycle_checks = Cell::new(0);
    let published = Cell::new(false);

    let result = publish_engine_gui_window_with_lifecycle_checks(
        || {
            let checks = lifecycle_checks.get() + 1;
            lifecycle_checks.set(checks);
            if checks == 1 {
                Ok(())
            } else {
                Err("Engine-owned plugin instance 'fixture' is unloading".to_string())
            }
        },
        || {
            published.set(true);
            Ok(())
        },
    );

    assert_eq!(
        result,
        Err("Engine-owned plugin instance 'fixture' is unloading".to_string())
    );
    assert!(published.get());
    assert_eq!(lifecycle_checks.get(), 2);
}

#[test]
fn cleanup_opened_engine_gui_after_rejected_lifecycle_closes_gui_and_window() {
    let closed_gui = Cell::new(false);
    let removed_window_label = Cell::new(false);
    let destroyed_window = Cell::new(false);

    let result = cleanup_opened_engine_gui_after_rejected_lifecycle(
        Err("Engine-owned plugin instance 'fixture' is unloading".to_string()),
        || {
            closed_gui.set(true);
        },
        || {
            removed_window_label.set(true);
        },
        || {
            destroyed_window.set(true);
        },
    );

    assert_eq!(
        result,
        Err("Engine-owned plugin instance 'fixture' is unloading".to_string())
    );
    assert!(closed_gui.get());
    assert!(removed_window_label.get());
    assert!(destroyed_window.get());
}

#[test]
fn cleanup_opened_engine_gui_after_rejected_lifecycle_keeps_gui_on_success() {
    let closed_gui = Cell::new(false);
    let removed_window_label = Cell::new(false);
    let destroyed_window = Cell::new(false);

    let result = cleanup_opened_engine_gui_after_rejected_lifecycle(
        Ok::<(), String>(()),
        || {
            closed_gui.set(true);
        },
        || {
            removed_window_label.set(true);
        },
        || {
            destroyed_window.set(true);
        },
    );

    assert_eq!(result, Ok(()));
    assert!(!closed_gui.get());
    assert!(!removed_window_label.get());
    assert!(!destroyed_window.get());
}

#[test]
fn publish_plugin_gui_window_in_label_order_inserts_label_before_showing() {
    let order = std::cell::RefCell::new(Vec::new());

    let result = publish_plugin_gui_window_in_label_order(
        || {
            order.borrow_mut().push("insert");
            Ok::<(), String>(())
        },
        || {
            order.borrow_mut().push("show");
        },
    );

    assert_eq!(result, Ok(()));
    assert_eq!(order.borrow().as_slice(), ["insert", "show"]);
}

/// A view lays itself out against its new parent from inside the attach, and
/// it may resize itself or state a size in scaled units while it does. Both
/// answers have to be installed before the open, or the editor draws at a
/// size the host window never took.
#[test]
fn open_editor_with_host_window_stated_first_states_the_window_before_the_open() {
    let mut order: Vec<&'static str> = Vec::new();

    let opened = open_editor_with_host_window_stated_first(
        &mut order,
        |order| order.push("window"),
        |order| {
            order.push("open");
            (640, 480)
        },
    );

    assert_eq!(opened, (640, 480));
    assert_eq!(order.as_slice(), ["window", "open"]);
}

/// The records a claim-helper test stands up: labels only, since the
/// publish-time claim those helpers model never touches the teardown
/// handshake.
fn labels_only(pairs: &[(&str, &str)]) -> PluginWindowRecords {
    let mut windows = PluginWindowRecords::default();
    for (instance_id, label) in pairs {
        windows.insert(instance_id.to_string(), label.to_string());
    }
    windows
}

/// The ordinary open: nothing touched the record while the window was being
/// built, so this opening takes it.
#[test]
fn an_opening_nothing_disturbed_claims_the_editor_record() {
    let mut windows = labels_only(&[("inst-1", "plugin-inst-1:1")]);

    let claimed = claim_editor_record_for_opened_window(
        &mut windows,
        "inst-1",
        Some("plugin-inst-1:1"),
        "plugin-inst-1:2",
    );

    assert_eq!(claimed.map_err(|error| error.to_string()), Ok(()));
    assert_eq!(
        windows.get("inst-1").map(String::as_str),
        Some("plugin-inst-1:2")
    );
}

/// The hole this closes: an OS-close reset claims by *removing* the record,
/// and it can do that between this open's already-open read and here. Its
/// teardown closes the plugin's GUI, so publishing anyway would show a
/// window over a dead editor.
#[test]
fn an_opening_whose_record_was_claimed_meanwhile_is_refused_rather_than_shown() {
    let mut windows = labels_only(&[]);

    let claimed = claim_editor_record_for_opened_window(
        &mut windows,
        "inst-1",
        Some("plugin-inst-1:1"),
        "plugin-inst-1:2",
    );

    assert!(claimed.is_err());
    assert!(
        windows.is_empty(),
        "a refused claim must leave the record exactly as it found it"
    );
}

/// The other side of the same race: another open won, and its window is the
/// one on screen.
#[test]
fn an_opening_a_newer_one_overtook_does_not_replace_its_record() {
    let mut windows = labels_only(&[("inst-1", "plugin-inst-1:3")]);

    let claimed = claim_editor_record_for_opened_window(
        &mut windows,
        "inst-1",
        Some("plugin-inst-1:1"),
        "plugin-inst-1:2",
    );

    assert!(claimed.is_err());
    assert_eq!(
        windows.get("inst-1").map(String::as_str),
        Some("plugin-inst-1:3")
    );
}

/// The first editor of an instance's life: no record, and none expected.
#[test]
fn a_first_opening_claims_a_record_that_was_never_there() {
    let mut windows = labels_only(&[]);

    let claimed =
        claim_editor_record_for_opened_window(&mut windows, "inst-1", None, "plugin-inst-1:1");

    assert_eq!(claimed.map_err(|error| error.to_string()), Ok(()));
    assert_eq!(
        windows.get("inst-1").map(String::as_str),
        Some("plugin-inst-1:1")
    );
}

/// `open_gui` failing leaves the plugin holding a resizer for a window the
/// caller is about to destroy — and, for CLAP, still answering resize
/// requests `true` against it. The close is that release.
#[test]
fn an_editor_that_failed_to_open_gives_the_host_window_back() {
    let mut plugin = RecordingPlugin {
        opens: None,
        calls: Vec::new(),
        can_resize: false,
        aspect_ratio: None,
        editor_window: None,
    };

    let opened = open_editor_or_release_host_window(
        &mut plugin,
        |plugin| plugin.set_editor_window_resizer(Arc::new(|_, _| {})),
        |plugin| plugin.open_gui(std::ptr::null_mut()),
    );

    assert!(opened.is_err());
    assert_eq!(plugin.calls.as_slice(), ["window", "open", "close"]);
}

/// The release is for the failure only: closing after a successful open
/// would tear down the editor the caller is about to show.
#[test]
fn an_editor_that_opened_keeps_the_host_window() {
    let mut plugin = RecordingPlugin {
        opens: Some((640, 480)),
        calls: Vec::new(),
        can_resize: false,
        aspect_ratio: None,
        editor_window: None,
    };

    let opened = open_editor_or_release_host_window(
        &mut plugin,
        |plugin| plugin.set_editor_window_resizer(Arc::new(|_, _| {})),
        |plugin| plugin.open_gui(std::ptr::null_mut()),
    );

    assert_eq!(opened.expect("the editor opens"), (640, 480));
    assert_eq!(plugin.calls.as_slice(), ["window", "open"]);
}

#[test]
fn publish_plugin_gui_window_in_label_order_skips_show_when_insert_fails() {
    let shown = Cell::new(false);

    let result = publish_plugin_gui_window_in_label_order(
        || Err("Failed to lock plugin_windows: poisoned".to_string()),
        || {
            shown.set(true);
        },
    );

    assert_eq!(
        result,
        Err("Failed to lock plugin_windows: poisoned".to_string())
    );
    assert!(!shown.get());
}
