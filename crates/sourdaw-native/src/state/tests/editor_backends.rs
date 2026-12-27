use daw_plugin_host::{AudioPlugin, EditorWindowResizer, PluginError, PluginParameter};
use std::ffi::c_void;
use std::sync::{Arc, Mutex};

/// A hosted plugin that is not a `ClapWrapper`.
///
/// The editor path used to reach a plugin only by downcasting it to that
/// one concrete type, so a backend like this one got "Plugin", "no editor"
/// and a refusal naming CLAP no matter what it implemented. Restore either
/// downcast and every assertion in
/// `a_non_clap_backend_is_reached_through_the_trait` fails.
struct EditorBackedTestPlugin {
    editor_open: Arc<std::sync::atomic::AtomicBool>,
}

impl AudioPlugin for EditorBackedTestPlugin {
    fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}

    fn set_parameter(&mut self, _: u32, _: f64) {}

    fn get_parameters(&self) -> Vec<PluginParameter> {
        Vec::new()
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }

    fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }

    fn get_name(&self) -> &str {
        "Test Backend Plugin"
    }

    fn has_gui(&self) -> bool {
        true
    }

    fn open_gui(&mut self, _: *mut c_void) -> Result<(u32, u32), PluginError> {
        self.editor_open
            .store(true, std::sync::atomic::Ordering::SeqCst);
        Ok((640, 480))
    }

    fn close_gui(&mut self) {
        self.editor_open
            .store(false, std::sync::atomic::Ordering::SeqCst);
    }
}

/// A backend that resizes its own editor, the way a real one does from
/// inside the plugin's own call into the host.
struct SelfResizingTestPlugin {
    /// Every editor call in order, so a resizer installed after the open is
    /// visible as one.
    calls: Arc<Mutex<Vec<&'static str>>>,
    resize: Option<EditorWindowResizer>,
}

impl AudioPlugin for SelfResizingTestPlugin {
    fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}

    fn set_parameter(&mut self, _: u32, _: f64) {}

    fn get_parameters(&self) -> Vec<PluginParameter> {
        Vec::new()
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }

    fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }

    fn has_gui(&self) -> bool {
        true
    }

    fn set_editor_window_resizer(&mut self, resize: EditorWindowResizer) {
        self.calls.lock().expect("call log").push("resizer");
        self.resize = Some(resize);
    }

    fn open_gui(&mut self, _: *mut c_void) -> Result<(u32, u32), PluginError> {
        self.calls.lock().expect("call log").push("open");
        // What a view does while it lays itself out against its new parent.
        let resize = self
            .resize
            .as_ref()
            // No resizer means the host opened against no window at all.
            .ok_or(PluginError::GuiUnsupported)?;
        resize(1024, 768);
        Ok((1024, 768))
    }
}

/// The `(width, height)` sizes a recording window was told, in order.
type WindowSizes = Arc<Mutex<Vec<(u32, u32)>>>;

/// The host window a self-resizing editor reaches.
fn recording_resizer(calls: &Arc<Mutex<Vec<&'static str>>>) -> (EditorWindowResizer, WindowSizes) {
    let sizes = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&sizes);
    let calls = Arc::clone(calls);
    let resize: EditorWindowResizer = Arc::new(move |width, height| {
        calls.lock().expect("call log").push("window");
        recorded.lock().expect("sizes").push((width, height));
    });
    (resize, sizes)
}

/// A plugin editor resizes itself, and it may do so during the attach — so
/// the host's window has to be reachable before the editor is opened, not
/// after it reports a size.
#[test]
fn the_window_resizer_reaches_the_plugin_before_its_editor_opens() {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let (resize, sizes) = recording_resizer(&calls);
    let mut plugin = SelfResizingTestPlugin {
        calls: Arc::clone(&calls),
        resize: None,
    };

    plugin.set_editor_window_resizer(resize);
    let size = plugin
        .open_gui(std::ptr::null_mut())
        .expect("a plugin given a resizer before the open can use it during one");

    assert_eq!(size, (1024, 768));
    assert_eq!(
        *calls.lock().expect("call log"),
        ["resizer", "open", "window"],
        "the resizer must be installed before the open, and reach the host window from inside it"
    );
    assert_eq!(*sizes.lock().expect("sizes"), [(1024, 768)]);
}

/// A backend that overrides no editor method and takes the trait defaults.
struct SilentTestPlugin;

impl AudioPlugin for SilentTestPlugin {
    fn process(&mut self, _: &[&[f32]], _: &mut [&mut [f32]], _: usize) {}

    fn set_parameter(&mut self, _: u32, _: f64) {}

    fn get_parameters(&self) -> Vec<PluginParameter> {
        Vec::new()
    }

    fn get_state(&self) -> Result<Vec<u8>, PluginError> {
        Ok(Vec::new())
    }

    fn set_state(&mut self, _: &[u8]) -> Result<(), PluginError> {
        Ok(())
    }
}

#[test]
fn a_non_clap_backend_is_reached_through_the_trait() {
    let editor_open = Arc::new(std::sync::atomic::AtomicBool::new(false));
    let mut plugin = EditorBackedTestPlugin {
        editor_open: Arc::clone(&editor_open),
    };

    assert_eq!(plugin.get_name(), "Test Backend Plugin");
    assert!(
        plugin.has_gui(),
        "a backend that reports an editor must be believed"
    );
    assert_eq!(
        plugin
            .open_gui(std::ptr::null_mut())
            .expect("the backend's editor opens"),
        (640, 480),
        "the editor size must come from the plugin, not from a downcast that missed"
    );
    assert!(
        editor_open.load(std::sync::atomic::Ordering::SeqCst),
        "open_gui must mark the editor open"
    );

    plugin.close_gui();
    assert!(
        !editor_open.load(std::sync::atomic::Ordering::SeqCst),
        "close_gui must mark the editor closed"
    );
}

/// The defaults are answers a backend can stand behind, and none of them
/// names a format: "not a CLAP plugin" was a true statement about the wrong
/// subject, and it will be wrong again for the next format.
#[test]
fn a_backend_with_no_editor_refuses_without_naming_a_format() {
    let mut plugin = SilentTestPlugin;

    assert_eq!(plugin.get_name(), "Plugin");
    assert!(!plugin.has_gui());

    let refusal = plugin
        .open_gui(std::ptr::null_mut())
        .expect_err("a plugin with no editor cannot open one");
    assert!(matches!(refusal, PluginError::GuiUnsupported), "{refusal}");
    let refusal = refusal.to_string();
    assert_eq!(refusal, "Plugin does not support GUI");
    assert!(
        !refusal.contains("CLAP"),
        "the refusal must describe the plugin, not the format it is not: {refusal}"
    );

    // A plugin with no editor has nothing to close, and closing it is not an
    // error a caller has to guard against.
    plugin.close_gui();
}
