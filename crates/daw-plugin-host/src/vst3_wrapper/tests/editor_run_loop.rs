//! Editor run-loop timers and event handlers.

use super::*;

/// A run loop is the one host interface whose availability is a platform fact.
/// On Linux an editor cannot run without one; everywhere else the platform's own
/// loop already runs it, and advertising one would invite a plugin onto a path
/// this host has no reason to serve.
#[test]
fn only_linux_offers_a_plugin_editor_a_run_loop() {
    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);
    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");

    let frame = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame");

    assert_eq!(
        frame.cast::<vst3::Steinberg::Linux::IRunLoop>().is_some(),
        cfg!(target_os = "linux"),
        "a run loop is offered on Linux and nowhere else"
    );
}

/// On Linux the editor's own animation runs on host timers. A registered timer
/// that never fires is an editor that never redraws.
#[cfg(target_os = "linux")]
#[test]
fn a_timer_registered_through_the_frame_fires_until_it_is_unregistered() {
    use vst3::Steinberg::Linux::{IRunLoop, IRunLoopTrait, ITimerHandler, ITimerHandlerTrait};

    #[derive(Default)]
    struct CountingTimer {
        wakes: AtomicU32,
    }

    impl Class for CountingTimer {
        type Interfaces = (ITimerHandler,);
    }

    impl ITimerHandlerTrait for CountingTimer {
        unsafe fn onTimer(&self) {
            self.wakes.fetch_add(1, Ordering::AcqRel);
        }
    }

    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);

    // Drop order: the handler must outlive the run-loop registration owned by
    // `wrapper`, because a panic unwinds locals in reverse declaration order
    // while a sibling test may still be pumping the global registry —
    // dropping the handler first would free it while still registered.
    let timer = ComWrapper::new(CountingTimer::default());
    let raw = timer
        .as_com_ref::<ITimerHandler>()
        .expect("the fake timer implements ITimerHandler")
        .as_ptr();

    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    let run_loop = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame")
        .cast::<IRunLoop>()
        .expect("a Linux editor must be able to get a run loop from its frame");

    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.registerTimer(raw, 1) }, kResultOk);

    assert!(
        wait_until(|| timer.wakes.load(Ordering::Acquire) > 0),
        "a registered timer must be serviced while the editor is open"
    );

    // SAFETY: the same live handler.
    assert_eq!(unsafe { run_loop.unregisterTimer(raw) }, kResultOk);
    pump_for(std::time::Duration::from_millis(100));
    let settled = timer.wakes.load(Ordering::Acquire);
    pump_for(std::time::Duration::from_millis(100));

    assert_eq!(
        timer.wakes.load(Ordering::Acquire),
        settled,
        "an unregistered timer must stop firing"
    );
}

/// The descriptor is the editor's own connection to the display server. A
/// handler that is not called when it becomes readable is an editor that never
/// processes an event.
#[cfg(target_os = "linux")]
#[test]
fn an_event_handler_registered_through_the_frame_is_called_on_descriptor_readiness() {
    use vst3::Steinberg::Linux::{
        FileDescriptor, IEventHandler, IEventHandlerTrait, IRunLoop, IRunLoopTrait,
    };

    #[derive(Default)]
    struct DrainingEventHandler {
        wakes: AtomicU32,
    }

    impl Class for DrainingEventHandler {
        type Interfaces = (IEventHandler,);
    }

    impl IEventHandlerTrait for DrainingEventHandler {
        unsafe fn onFDIsSet(&self, fd: FileDescriptor) {
            // Drained, as a real editor drains its connection: leaving the byte
            // there would keep the descriptor readable and spin the service.
            let mut byte = 0u8;
            // SAFETY: `fd` is the descriptor the host reports readable, which this
            // test keeps open until after unregistering; `byte` is a local one-byte buffer.
            unsafe { libc::read(fd, std::ptr::addr_of_mut!(byte).cast(), 1) };
            self.wakes.fetch_add(1, Ordering::AcqRel);
        }
    }

    let editor = FakeEditor::sized(800, 600);
    let state = state_with_editor(&editor);

    // Drop order: the handler must outlive the run-loop registration owned by
    // `wrapper`, because a panic unwinds locals in reverse declaration order
    // while a sibling test may still be pumping the global registry —
    // dropping the handler first would free it while still registered.
    let handler = ComWrapper::new(DrainingEventHandler::default());
    let raw = handler
        .as_com_ref::<IEventHandler>()
        .expect("the fake handler implements IEventHandler")
        .as_ptr();

    let mut wrapper = load(&state, COMBINED_CID);
    wrapper
        .open_gui(ptr::null_mut())
        .expect("the fake editor opens");
    let run_loop = editor
        .frame
        .lock()
        .expect("frame mutex")
        .clone()
        .expect("the host must install a frame")
        .cast::<IRunLoop>()
        .expect("a Linux editor must be able to get a run loop from its frame");

    let mut ends: [libc::c_int; 2] = [0; 2];
    // SAFETY: `ends` is a live two-element array, which is what `pipe` takes.
    assert_eq!(unsafe { libc::pipe(ends.as_mut_ptr()) }, 0);
    let (read_end, write_end) = (ends[0], ends[1]);

    // SAFETY: `raw` borrows a live handler this test owns.
    let registered = unsafe { run_loop.registerEventHandler(raw, read_end) };
    assert_eq!(registered, kResultOk);

    assert!(
        !wait_briefly(|| handler.wakes.load(Ordering::Acquire) > 0),
        "nothing is readable yet, so a handler called here was called on registration"
    );

    // SAFETY: one byte from a live buffer onto an open descriptor.
    let written = unsafe { libc::write(write_end, b"x".as_ptr().cast(), 1) };
    assert_eq!(written, 1);
    assert!(
        wait_until(|| handler.wakes.load(Ordering::Acquire) > 0),
        "a readable descriptor must reach its handler"
    );

    // SAFETY: `raw` still borrows the live handler `handler` owns, registered above.
    let unregistered = unsafe { run_loop.unregisterEventHandler(raw) };
    assert_eq!(unregistered, kResultOk);
    // SAFETY: `write_end` is the pipe's write descriptor this test opened and
    // has not closed; nothing uses it after this.
    unsafe { libc::close(write_end) };
    // SAFETY: `read_end` is the pipe's read descriptor this test opened, no
    // longer registered with the run loop; nothing uses it after this.
    unsafe { libc::close(read_end) };
}
