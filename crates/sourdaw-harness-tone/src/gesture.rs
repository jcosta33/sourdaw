use crate::plugin::instance_from_plugin;
use crate::tone::Tone;
use clap_sys::events::{
    clap_event_header, clap_event_param_gesture, clap_event_param_value, clap_output_events,
    CLAP_CORE_EVENT_SPACE_ID, CLAP_EVENT_IS_LIVE, CLAP_EVENT_PARAM_GESTURE_BEGIN,
    CLAP_EVENT_PARAM_GESTURE_END, CLAP_EVENT_PARAM_VALUE,
};
use clap_sys::ext::params::{clap_host_params, CLAP_EXT_PARAMS};
use clap_sys::ext::posix_fd_support::{
    clap_host_posix_fd_support, clap_plugin_posix_fd_support, clap_posix_fd_flags,
    CLAP_EXT_POSIX_FD_SUPPORT, CLAP_POSIX_FD_READ,
};
use clap_sys::ext::timer_support::{
    clap_host_timer_support, clap_plugin_timer_support, CLAP_EXT_TIMER_SUPPORT,
};
use clap_sys::host::clap_host;
use clap_sys::plugin::clap_plugin;
use std::cell::Cell;
use std::ffi::{c_void, CStr};
use std::mem::size_of;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

const CAPACITY: usize = 32;
const BEGIN: u64 = u64::MAX;
const END: u64 = u64::MAX - 1;

pub(crate) struct Gesture {
    host: *const clap_host,
    request_callback: Option<unsafe extern "C" fn(*const clap_host)>,
    detached: AtomicBool,
    callback_pending: AtomicBool,
    retired: AtomicBool,
    slots: [AtomicU64; CAPACITY],
    written: AtomicUsize,
    read: AtomicUsize,
    // Only the main-thread producer touches the bracket and registrations.
    dragging: Cell<bool>,
    latest: Cell<f64>,
    fd: Cell<Option<i32>>,
    timer: Cell<Option<u32>>,
}

impl Gesture {
    pub(crate) fn new(host: *const clap_host) -> Self {
        // SAFETY: a non-null factory host remains immutable and live until destruction.
        let request_callback = unsafe { host.as_ref() }.and_then(|host| host.request_callback);
        Self {
            host,
            request_callback,
            detached: AtomicBool::new(true),
            callback_pending: AtomicBool::new(false),
            retired: AtomicBool::new(false),
            slots: std::array::from_fn(|_| AtomicU64::new(0)),
            written: AtomicUsize::new(0),
            read: AtomicUsize::new(0),
            dragging: Cell::new(false),
            latest: Cell::new(crate::tone::LEVEL_DEFAULT),
            fd: Cell::new(None),
            timer: Cell::new(None),
        }
    }

    fn remaining(&self) -> usize {
        let written = self.written.load(Ordering::Relaxed);
        CAPACITY - written.wrapping_sub(self.read.load(Ordering::Acquire))
    }

    fn push(&self, event: u64) {
        let written = self.written.load(Ordering::Relaxed);
        self.slots[written % CAPACITY].store(event, Ordering::Relaxed);
        self.written
            .store(written.wrapping_add(1), Ordering::Release);
    }

    pub(crate) fn begin(&self, level: f64) -> bool {
        if self.retired.load(Ordering::Acquire) || self.dragging.get() || self.remaining() < 4 {
            return false;
        }
        self.dragging.set(true);
        self.latest.set(level);
        self.push(BEGIN);
        self.push(level.to_bits());
        true
    }

    pub(crate) fn motion(&self, level: f64) {
        if !self.dragging.get() {
            return;
        }
        self.latest.set(level);
        // Two slots remain reserved until the terminal value and end are published.
        if self.remaining() > 2 {
            self.push(level.to_bits());
        }
    }

    pub(crate) fn finish(&self) {
        if !self.dragging.replace(false) {
            return;
        }
        self.push(self.latest.get().to_bits());
        self.push(END);
    }

    pub(crate) fn display_level(&self, tone: &Tone) -> f64 {
        if self.dragging.get() || self.pending() {
            return self.latest.get();
        }
        tone.level()
    }

    fn request_detached_retry(&self) {
        if self.retired.load(Ordering::Acquire) || !self.detached.load(Ordering::Acquire) {
            return;
        }
        let Some(request) = self.request_callback else {
            return;
        };
        if !self.callback_pending.swap(true, Ordering::AcqRel) {
            // SAFETY: the cached host callback only publishes a main-thread notification.
            unsafe { request(self.host) };
        }
    }

    pub(crate) fn on_main_thread(&self) {
        if !self.callback_pending.swap(false, Ordering::AcqRel) {
            return;
        }
        if !self.retired.load(Ordering::Acquire)
            && self.detached.load(Ordering::Acquire)
            && self.pending()
        {
            self.request_flush();
        }
    }

    fn pending(&self) -> bool {
        self.written.load(Ordering::Acquire) != self.read.load(Ordering::Relaxed)
    }

    fn request_flush(&self) {
        // SAFETY: the factory host remains live until plugin destruction.
        if let Some(params) = unsafe { self.host_extension::<clap_host_params>(CLAP_EXT_PARAMS) } {
            if let Some(request) = params.request_flush {
                // SAFETY: called on the main thread after publishing the output.
                unsafe { request(self.host) };
            }
        }
    }

    unsafe fn host_extension<T>(&self, id: &CStr) -> Option<&T> {
        // SAFETY: a non-null factory host is live for the plugin lifetime.
        let host = unsafe { self.host.as_ref() }?;
        let get = host.get_extension?;
        // SAFETY: `id` is static and the host owns its extension descriptor.
        let extension = unsafe { get(self.host, id.as_ptr()) };
        // SAFETY: callers use the matching CLAP extension type for `id`.
        unsafe { extension.cast::<T>().as_ref() }
    }

    pub(crate) fn attach(&self, fd: i32) -> bool {
        if self.retired.load(Ordering::Acquire)
            || self.request_callback.is_none()
            || fd < 0
            || self.fd.get().is_some()
        {
            return false;
        }
        // SAFETY: these are the matching CLAP host extension types.
        let Some(fds) = (unsafe {
            self.host_extension::<clap_host_posix_fd_support>(CLAP_EXT_POSIX_FD_SUPPORT)
        }) else {
            return false;
        };
        // SAFETY: this is the matching CLAP timer extension type.
        let Some(timers) =
            (unsafe { self.host_extension::<clap_host_timer_support>(CLAP_EXT_TIMER_SUPPORT) })
        else {
            return false;
        };
        // SAFETY: this is the matching CLAP parameter extension type.
        let params = unsafe { self.host_extension::<clap_host_params>(CLAP_EXT_PARAMS) };
        if !params.is_some_and(|params| params.request_flush.is_some()) {
            return false;
        }
        let (Some(register_fd), Some(unregister_fd), Some(register_timer), Some(_)) =
            (
                fds.register_fd,
                fds.unregister_fd,
                timers.register_timer,
                timers.unregister_timer,
            )
        else {
            return false;
        };
        // SAFETY: `fd` belongs to the new live XCB connection; main thread only.
        if !unsafe { register_fd(self.host, fd, CLAP_POSIX_FD_READ) } {
            return false;
        }
        let mut timer = 0;
        // SAFETY: the timer id out-parameter is writable for this call.
        if !unsafe { register_timer(self.host, 30, &mut timer) } {
            // SAFETY: rolls back this successful fd registration before XCB teardown.
            unsafe { unregister_fd(self.host, fd) };
            return false;
        }
        self.cancel_timer();
        self.fd.set(Some(fd));
        self.timer.set(Some(timer));
        self.detached.store(false, Ordering::Release);
        self.callback_pending.store(false, Ordering::Release);
        true
    }

    fn detach_fd(&self) {
        if let Some(fd) = self.fd.take() {
            // SAFETY: this is the matching CLAP fd extension type.
            if let Some(fds) = unsafe {
                self.host_extension::<clap_host_posix_fd_support>(CLAP_EXT_POSIX_FD_SUPPORT)
            } {
                if let Some(unregister) = fds.unregister_fd {
                    // SAFETY: clear registration before destroying its connection.
                    unsafe { unregister(self.host, fd) };
                }
            }
        }
    }

    fn cancel_timer(&self) {
        if let Some(timer) = self.timer.take() {
            // SAFETY: this is the matching CLAP timer extension type.
            if let Some(timers) =
                unsafe { self.host_extension::<clap_host_timer_support>(CLAP_EXT_TIMER_SUPPORT) }
            {
                if let Some(unregister) = timers.unregister_timer {
                    // SAFETY: this instance owns the registered timer id.
                    unsafe { unregister(self.host, timer) };
                }
            }
        }
    }

    pub(crate) unsafe fn drain(&self, tone: &Tone, output: *const clap_output_events) {
        if self.retired.load(Ordering::Acquire) {
            return;
        }
        // SAFETY: a non-null output list is live for the process/flush call.
        let Some(events) = (unsafe { output.as_ref() }) else {
            return;
        };
        let Some(push) = events.try_push else {
            return;
        };
        let mut read = self.read.load(Ordering::Relaxed);
        let frontier = self.written.load(Ordering::Acquire);
        while read != frontier {
            let value = self.slots[read % CAPACITY].load(Ordering::Relaxed);
            let accepted = if value == BEGIN || value == END {
                let type_ = if value == BEGIN {
                    CLAP_EVENT_PARAM_GESTURE_BEGIN
                } else {
                    CLAP_EVENT_PARAM_GESTURE_END
                };
                let event = clap_event_param_gesture {
                    header: header(type_, size_of::<clap_event_param_gesture>()),
                    param_id: crate::params::LEVEL_PARAM_ID,
                };
                // SAFETY: the stack event is live throughout the synchronous output call.
                unsafe { push(output, &event.header) }
            } else {
                let event = clap_event_param_value {
                    header: header(CLAP_EVENT_PARAM_VALUE, size_of::<clap_event_param_value>()),
                    param_id: crate::params::LEVEL_PARAM_ID,
                    cookie: ptr::null_mut(),
                    note_id: -1,
                    port_index: -1,
                    channel: -1,
                    key: -1,
                    value: f64::from_bits(value),
                };
                // SAFETY: the stack event is live throughout the synchronous output call.
                let accepted = unsafe { push(output, &event.header) };
                if accepted {
                    tone.set_level(event.value);
                }
                accepted
            };
            if !accepted {
                self.request_detached_retry();
                break;
            }
            read = read.wrapping_add(1);
            self.read.store(read, Ordering::Release);
        }
    }
}

fn header(type_: u16, size: usize) -> clap_event_header {
    clap_event_header {
        size: size as u32,
        time: 0,
        space_id: CLAP_CORE_EVENT_SPACE_ID,
        type_,
        flags: CLAP_EVENT_IS_LIVE,
    }
}

pub(crate) unsafe fn close(plugin: *const clap_plugin, destroying: bool) {
    // SAFETY: the caller supplies a live instance on the main thread.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return;
    };
    let Some(gesture) = &instance.gesture else {
        return;
    };
    gesture.detached.store(true, Ordering::Release);
    if destroying {
        gesture.retired.store(true, Ordering::Release);
        gesture.callback_pending.store(false, Ordering::Release);
        gesture.dragging.set(false);
        gesture
            .read
            .store(gesture.written.load(Ordering::Acquire), Ordering::Release);
    }
    gesture.detach_fd();
    gesture.cancel_timer();
    if !destroying {
        gesture.finish();
    }
    if let Ok(mut editor) = instance.editor.lock() {
        *editor = None;
    }
    if !destroying && gesture.pending() {
        gesture.request_flush();
    }
}

unsafe fn pump(plugin: *const clap_plugin) {
    // SAFETY: run-loop callbacks are on the main thread for a live instance.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return;
    };
    let Some(gesture) = &instance.gesture else {
        return;
    };
    if let Ok(mut editor) = instance.editor.lock() {
        if let Some(editor) = editor.as_mut() {
            editor.pump(gesture, &instance.tone);
        }
    }
    if gesture.pending() {
        gesture.request_flush();
    }
}

unsafe extern "C" fn on_fd(plugin: *const clap_plugin, fd: i32, flags: clap_posix_fd_flags) {
    // SAFETY: the host supplies a live plugin for this callback.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return;
    };
    if instance
        .gesture
        .as_ref()
        .is_some_and(|gesture| gesture.fd.get() == Some(fd))
        && flags & CLAP_POSIX_FD_READ != 0
    {
        // SAFETY: only the current registered connection is admitted.
        unsafe { pump(plugin) };
    }
}

unsafe extern "C" fn on_timer(plugin: *const clap_plugin, timer: u32) {
    // SAFETY: the host supplies a live plugin for this callback.
    let Some(instance) = (unsafe { instance_from_plugin(plugin) }) else {
        return;
    };
    if instance
        .gesture
        .as_ref()
        .is_some_and(|gesture| gesture.timer.get() == Some(timer))
    {
        // SAFETY: only the current registered timer is admitted.
        unsafe { pump(plugin) };
    }
}

static FD_SUPPORT: clap_plugin_posix_fd_support = clap_plugin_posix_fd_support {
    on_fd: Some(on_fd),
};
static TIMER_SUPPORT: clap_plugin_timer_support = clap_plugin_timer_support {
    on_timer: Some(on_timer),
};

pub(crate) unsafe fn extension(plugin: *const clap_plugin, id: &CStr) -> *const c_void {
    // SAFETY: the host queries extensions on a live plugin.
    if !unsafe { instance_from_plugin(plugin) }.is_some_and(|instance| instance.gesture.is_some()) {
        return ptr::null();
    }
    if id == CLAP_EXT_POSIX_FD_SUPPORT {
        return (&raw const FD_SUPPORT).cast();
    }
    if id == CLAP_EXT_TIMER_SUPPORT {
        return (&raw const TIMER_SUPPORT).cast();
    }
    ptr::null()
}

#[cfg(test)]
mod tests;
