use super::*;
use crate::gesture::Gesture;
use crate::tone::Tone;

type GetFd = unsafe extern "C" fn(*mut c_void) -> c_int;
type Poll = unsafe extern "C" fn(*mut c_void) -> *mut c_void;
type ChangeAttributes = unsafe extern "C" fn(*mut c_void, u32, u32, *const u32) -> VoidCookie;
type CreateGc = unsafe extern "C" fn(*mut c_void, u32, u32, u32, *const u32) -> VoidCookie;
type Fill = unsafe extern "C" fn(*mut c_void, u32, u32, u32, *const Rectangle) -> VoidCookie;
type Text = unsafe extern "C" fn(*mut c_void, u8, u32, u32, i16, i16, *const c_char) -> VoidCookie;
type Clear = unsafe extern "C" fn(*mut c_void, u8, u32, i16, i16, u16, u16) -> VoidCookie;

#[repr(C)]
struct Rectangle {
    x: i16,
    y: i16,
    width: u16,
    height: u16,
}

#[repr(C)]
struct PointerEvent {
    response_type: u8,
    detail: u8,
    sequence: u16,
    time: u32,
    root: u32,
    event: u32,
    child: u32,
    root_x: i16,
    root_y: i16,
    event_x: i16,
    event_y: i16,
    state: u16,
    same_screen: u8,
    pad: u8,
}

pub(super) struct GestureWindow {
    gc: u32,
    get_fd: GetFd,
    poll: Poll,
    fill: Fill,
    text: Text,
    clear: Clear,
    free_gc: WindowRequest,
}

impl GestureWindow {
    pub(super) fn new(editor: &Editor) -> Result<Self, String> {
        let library = &editor.xcb._library;
        // SAFETY: every symbol is loaded with its XCB ABI signature.
        let get_fd = unsafe { symbol::<GetFd>(library, c"xcb_get_file_descriptor") }?;
        // SAFETY: `Poll` matches the XCB event polling ABI.
        let poll = unsafe { symbol::<Poll>(library, c"xcb_poll_for_event") }?;
        // SAFETY: `ChangeAttributes` matches the checked XCB attribute ABI.
        let attributes = unsafe {
            symbol::<ChangeAttributes>(library, c"xcb_change_window_attributes_checked")
        }?;
        // SAFETY: `CreateGc` matches the checked XCB graphics context ABI.
        let create_gc = unsafe { symbol::<CreateGc>(library, c"xcb_create_gc_checked") }?;
        // SAFETY: `Fill` matches the XCB rectangle fill ABI.
        let fill = unsafe { symbol::<Fill>(library, c"xcb_poly_fill_rectangle") }?;
        // SAFETY: `Text` matches the XCB eight-bit image text ABI.
        let text = unsafe { symbol::<Text>(library, c"xcb_image_text_8") }?;
        // SAFETY: `Clear` matches the XCB clear area ABI.
        let clear = unsafe { symbol::<Clear>(library, c"xcb_clear_area") }?;
        // SAFETY: freeing a GC uses the single-resource XCB request ABI.
        let free_gc = unsafe { symbol::<WindowRequest>(library, c"xcb_free_gc") }?;
        let Some(window) = editor.window else {
            return Err("no child window for the gesture control".to_string());
        };
        let events = (1 << 2) | (1 << 3) | (1 << 6) | (1 << 15);
        let values = [0xffffff, events];
        // SAFETY: the mask selects the background pixel followed by event mask.
        let changed = unsafe {
            attributes(
                editor.connection.as_ptr(),
                window,
                (1 << 1) | (1 << 11),
                values.as_ptr(),
            )
        };
        editor.check("to select pointer and exposure events", changed)?;
        // SAFETY: this is a live connection with a fresh resource id.
        let gc = unsafe { (editor.xcb.generate_id)(editor.connection.as_ptr()) };
        let colors = [0x202020, 0xffffff];
        // SAFETY: foreground/background mask reads two color values.
        let created = unsafe {
            create_gc(
                editor.connection.as_ptr(),
                gc,
                window,
                (1 << 2) | (1 << 3),
                colors.as_ptr(),
            )
        };
        editor.check("to create the Level graphics context", created)?;
        Ok(Self {
            gc,
            get_fd,
            poll,
            fill,
            text,
            clear,
            free_gc,
        })
    }

    pub(super) fn fd(&self, editor: &Editor) -> i32 {
        // SAFETY: the editor owns a live XCB connection.
        unsafe { (self.get_fd)(editor.connection.as_ptr()) }
    }

    pub(super) fn release(self, editor: &Editor) {
        // SAFETY: the GC is owned by this editor and its connection is still live.
        unsafe { (self.free_gc)(editor.connection.as_ptr(), self.gc) };
    }

    fn draw(&self, editor: &Editor, level: f64) {
        let Some(window) = editor.window else {
            return;
        };
        // SAFETY: clearing the owned window uses its configured background pixel.
        unsafe { (self.clear)(editor.connection.as_ptr(), 0, window, 0, 0, 0, 0) };
        let rectangles = [
            Rectangle {
                x: 32,
                y: 80,
                width: 320,
                height: 2,
            },
            Rectangle {
                x: 32 + (level * 312.0) as i16,
                y: 64,
                width: 8,
                height: 34,
            },
        ];
        // SAFETY: the live rectangle array contains the two requested rectangles.
        unsafe {
            (self.fill)(
                editor.connection.as_ptr(),
                window,
                self.gc,
                2,
                rectangles.as_ptr(),
            )
        };
        let label = b"Level: drag to change";
        // SAFETY: the label has exactly the supplied byte length and no retained pointer.
        unsafe {
            (self.text)(
                editor.connection.as_ptr(),
                label.len() as u8,
                window,
                self.gc,
                32,
                42,
                label.as_ptr().cast(),
            )
        };
        // SAFETY: flushing the live connection runs only on the main thread.
        unsafe { (editor.xcb.flush)(editor.connection.as_ptr()) };
    }
}

fn level_at(x: i16) -> f64 {
    ((f64::from(x) - 32.0) / 320.0).clamp(0.0, 1.0)
}

fn pointer(gesture: &Gesture, window: u32, event: &PointerEvent) {
    if event.event != window || event.same_screen == 0 || event.response_type & 0x80 != 0 {
        return;
    }
    match event.response_type {
        4 if event.detail == 1
            && (32..=352).contains(&event.event_x)
            && (64..=100).contains(&event.event_y) =>
        {
            gesture.begin(level_at(event.event_x));
        }
        6 if event.state & (1 << 8) != 0 => gesture.motion(level_at(event.event_x)),
        5 if event.detail == 1 => {
            gesture.motion(level_at(event.event_x));
            gesture.finish();
        }
        _ => {}
    }
}

impl Editor {
    pub(crate) fn pump(&mut self, gesture: &Gesture, tone: &Tone) {
        let Some(control) = &self.gesture else {
            return;
        };
        let Some(window) = self.window else {
            return;
        };
        // Bound main-thread work; the timer drains XCB's already-buffered remainder.
        for _ in 0..128 {
            // SAFETY: XCB returns an owned event allocation or null, never blocks.
            let event = unsafe { (control.poll)(self.connection.as_ptr()) };
            let Some(event) = NonNull::new(event) else {
                break;
            };
            // SAFETY: every XCB event allocation contains the 32-byte wire event.
            let bytes = unsafe { &*event.as_ptr().cast::<[u8; 32]>() };
            if bytes[0] == 12 {
                let exposed = u32::from_ne_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
                if exposed == window {
                    control.draw(self, gesture.display_level(tone));
                }
            } else if matches!(bytes[0], 4..=6) {
                // SAFETY: these three core pointer events share `PointerEvent`'s wire layout.
                let pointer_event = unsafe { &*event.as_ptr().cast::<PointerEvent>() };
                pointer(gesture, window, pointer_event);
                control.draw(self, gesture.display_level(tone));
            }
            // SAFETY: this poll returned an allocation owned by this caller.
            unsafe { free(event.as_ptr()) };
        }
    }
}

#[cfg(test)]
mod tests;
