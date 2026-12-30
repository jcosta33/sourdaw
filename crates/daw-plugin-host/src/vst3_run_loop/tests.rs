use super::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use vst3::{Class, ComWrapper};

/// A plugin's timer handler, counting the wakes it was given.
#[derive(Default)]
struct CountingTimerHandler {
    wakes: AtomicUsize,
}

impl Class for CountingTimerHandler {
    type Interfaces = (ITimerHandler,);
}

impl ITimerHandlerTrait for CountingTimerHandler {
    unsafe fn onTimer(&self) {
        self.wakes.fetch_add(1, Ordering::AcqRel);
    }
}

/// A plugin's event handler, recording the descriptors it was woken for.
#[derive(Default)]
struct RecordingEventHandler {
    woken_for: Mutex<Vec<FileDescriptor>>,
}

impl Class for RecordingEventHandler {
    type Interfaces = (IEventHandler,);
}

impl IEventHandlerTrait for RecordingEventHandler {
    unsafe fn onFDIsSet(&self, fd: FileDescriptor) {
        self.woken_for
            .lock()
            .expect("descriptor log mutex")
            .push(fd);
    }
}

/// A descriptor number nothing in this process has open, so `poll` answers
/// `POLLNVAL` for it — what a plugin that closed its connection without
/// unregistering leaves behind. Far above any number the runtime can hand
/// out, so no concurrently running test can make it valid again.
const NEVER_OPEN_DESCRIPTOR: FileDescriptor = 1_000_000;

/// A pipe whose read end a test registers and whose write end it makes
/// readable on demand.
struct Pipe {
    read: FileDescriptor,
    write: FileDescriptor,
}

impl Pipe {
    fn open() -> Self {
        let mut ends: [libc::c_int; 2] = [0; 2];
        // SAFETY: `ends` is a live two-element array, which is what `pipe`
        // documents its argument to be.
        let created = unsafe { libc::pipe(ends.as_mut_ptr()) };
        assert_eq!(created, 0, "the test pipe must open");
        Self {
            read: ends[0],
            write: ends[1],
        }
    }

    fn make_readable(&self) {
        let byte = b"x";
        // SAFETY: one byte from a live buffer onto an open descriptor.
        let written = unsafe { libc::write(self.write, byte.as_ptr().cast(), 1) };
        assert_eq!(written, 1, "the test pipe must accept a byte");
    }

    /// Close the writing end, which is what a plugin's connection dying
    /// looks like from the descriptor the host watches: the read end polls
    /// ready and hung up at once, for ever.
    fn hang_up(&mut self) {
        if self.write < 0 {
            return;
        }
        // SAFETY: the descriptor is open and owned by this value.
        unsafe { libc::close(self.write) };
        self.write = -1;
    }
}

impl Drop for Pipe {
    fn drop(&mut self) {
        self.hang_up();
        // SAFETY: the read descriptor is open and owned by this value.
        unsafe { libc::close(self.read) };
    }
}

/// A registered timer must actually be called, and calling it is the whole
/// reason a Linux editor animates at all.
#[test]
fn a_registered_timer_fires_when_it_comes_due() {
    let run_loop = HostRunLoop::new();
    let handler = ComWrapper::new(CountingTimerHandler::default());
    let raw = handler
        .as_com_ref::<ITimerHandler>()
        .expect("the fake handler implements ITimerHandler")
        .as_ptr();

    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.register_timer(raw, 10) }, kResultOk);

    // Before the interval elapses nothing is due, so a pass that fired here
    // would be firing on registration rather than on time.
    assert_eq!(run_loop.service_timers(Instant::now()), 0);
    assert_eq!(
        run_loop.service_timers(Instant::now() + Duration::from_millis(10)),
        1
    );
    assert_eq!(handler.wakes.load(Ordering::Acquire), 1);
}

/// A timer the plugin has taken back must stop firing. A host that keeps
/// calling one is calling into an object the editor has finished with.
#[test]
fn unregistering_a_timer_stops_it_firing() {
    let run_loop = HostRunLoop::new();
    let handler = ComWrapper::new(CountingTimerHandler::default());
    let raw = handler
        .as_com_ref::<ITimerHandler>()
        .expect("the fake handler implements ITimerHandler")
        .as_ptr();

    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.register_timer(raw, 10) }, kResultOk);
    assert_eq!(
        run_loop.service_timers(Instant::now() + Duration::from_millis(10)),
        1
    );
    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.unregister_timer(raw) }, kResultOk);

    assert_eq!(
        run_loop.service_timers(Instant::now() + Duration::from_secs(1)),
        0,
        "an unregistered timer must not fire again"
    );
    assert_eq!(handler.wakes.load(Ordering::Acquire), 1);
}

/// The descriptor is the editor's own connection. A handler that is not
/// called when it becomes readable is an editor that never processes an
/// event.
#[test]
fn a_registered_event_handler_is_called_when_its_descriptor_is_readable() {
    let run_loop = HostRunLoop::new();
    let pipe = Pipe::open();
    let handler = ComWrapper::new(RecordingEventHandler::default());
    let raw = handler
        .as_com_ref::<IEventHandler>()
        .expect("the fake handler implements IEventHandler")
        .as_ptr();

    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.register_event_handler(raw, pipe.read) },
        kResultOk
    );

    // Nothing has been written, so a handler called here would be called on
    // registration rather than on readiness.
    assert_eq!(run_loop.service_file_descriptors(), 0);

    pipe.make_readable();
    assert_eq!(run_loop.service_file_descriptors(), 1);
    assert_eq!(
        *handler.woken_for.lock().expect("descriptor log mutex"),
        vec![pipe.read],
        "the handler must be told which descriptor woke it"
    );
}

/// A descriptor the plugin has taken back must stop waking it, even while
/// the descriptor stays readable.
#[test]
fn unregistering_an_event_handler_stops_it_being_called() {
    let run_loop = HostRunLoop::new();
    let pipe = Pipe::open();
    let handler = ComWrapper::new(RecordingEventHandler::default());
    let raw = handler
        .as_com_ref::<IEventHandler>()
        .expect("the fake handler implements IEventHandler")
        .as_ptr();

    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.register_event_handler(raw, pipe.read) },
        kResultOk
    );
    pipe.make_readable();
    assert_eq!(run_loop.service_file_descriptors(), 1);
    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.unregister_event_handler(raw) },
        kResultOk
    );

    assert_eq!(
        run_loop.service_file_descriptors(),
        0,
        "an unregistered handler must not be called again"
    );
    assert_eq!(
        handler
            .woken_for
            .lock()
            .expect("descriptor log mutex")
            .len(),
        1
    );
}

/// Two handlers may watch one descriptor — a plugin with two views on one
/// X11 connection is the ordinary case. Waking only the one that registered
/// first leaves the other's editor deaf for as long as both are registered.
#[test]
fn every_handler_registered_on_one_descriptor_is_woken() {
    let run_loop = HostRunLoop::new();
    let pipe = Pipe::open();
    let first = ComWrapper::new(RecordingEventHandler::default());
    let second = ComWrapper::new(RecordingEventHandler::default());

    for handler in [&first, &second] {
        let raw = handler
            .as_com_ref::<IEventHandler>()
            .expect("the fake handler implements IEventHandler")
            .as_ptr();
        assert_eq!(
            // SAFETY: `raw` borrows a live handler this test owns.
            unsafe { run_loop.register_event_handler(raw, pipe.read) },
            kResultOk
        );
    }

    pipe.make_readable();
    assert_eq!(
        run_loop.service_file_descriptors(),
        2,
        "both handlers on the ready descriptor must be called"
    );
    for handler in [&first, &second] {
        assert_eq!(
            *handler.woken_for.lock().expect("descriptor log mutex"),
            vec![pipe.read]
        );
    }
}

/// A plugin whose connection ends is owed one last wake: it learns the end
/// from the read it makes inside its own handler, and a host that forgot the
/// registration before dispatching would leave it waiting for an event that
/// can never arrive. The registration goes immediately afterwards, because a
/// hung-up descriptor polls ready for ever.
#[test]
fn a_descriptor_that_hangs_up_is_woken_once_and_then_forgotten() {
    let run_loop = HostRunLoop::new();
    let mut pipe = Pipe::open();
    let handler = ComWrapper::new(RecordingEventHandler::default());
    let raw = handler
        .as_com_ref::<IEventHandler>()
        .expect("the fake handler implements IEventHandler")
        .as_ptr();

    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.register_event_handler(raw, pipe.read) },
        kResultOk
    );

    pipe.hang_up();

    assert_eq!(
        run_loop.service_file_descriptors(),
        1,
        "the handler must be told the descriptor it waits on has ended"
    );
    assert_eq!(
        *handler.woken_for.lock().expect("descriptor log mutex"),
        vec![pipe.read]
    );

    assert_eq!(
        run_loop.service_file_descriptors(),
        0,
        "a hung-up descriptor must stop being dispatched, not wake for ever"
    );
    assert_eq!(
        handler
            .woken_for
            .lock()
            .expect("descriptor log mutex")
            .len(),
        1,
        "the last wake is one wake"
    );
    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.unregister_event_handler(raw) },
        kResultFalse,
        "the registry must no longer watch the ended descriptor"
    );
}

/// A plugin is entitled to act on the last wake it is given: unregister,
/// close the connection, reconnect, and register a new handler. The kernel
/// hands the reconnection the lowest free descriptor number, which is the
/// one just released — so the pass that is about to forget the dead
/// registration finds a live one wearing the same number. Forgetting by
/// number takes the reconnected editor's handler with it and the editor goes
/// deaf without a sound.
#[test]
fn a_registration_made_during_a_pass_survives_that_pass_forgetting_its_number() {
    let run_loop = HostRunLoop::new();
    let pipe = Pipe::open();
    let ending = ComWrapper::new(RecordingEventHandler::default());
    let reconnected = ComWrapper::new(RecordingEventHandler::default());
    let raw = |handler: &ComWrapper<RecordingEventHandler>| {
        handler
            .as_com_ref::<IEventHandler>()
            .expect("the fake handler implements IEventHandler")
            .as_ptr()
    };

    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.register_event_handler(raw(&ending), pipe.read) },
        kResultOk
    );

    // What the pass settles before it dispatches: the registration that
    // was on the descriptor when `poll` reported it dead.
    let doomed = run_loop.registrations_on(&HashSet::from([pipe.read]));

    // What the plugin does while being dispatched: a new handler appears
    // on the same descriptor number.
    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.register_event_handler(raw(&reconnected), pipe.read) },
        kResultOk
    );

    run_loop.drop_registrations(&doomed);

    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.unregister_event_handler(raw(&ending)) },
        kResultFalse,
        "the registration the pass found dead must be gone"
    );
    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.unregister_event_handler(raw(&reconnected)) },
        kResultOk,
        "the registration made during the pass must have survived it"
    );
}

/// A descriptor the kernel refuses is never readable and never will be, and
/// `poll` returns on it instantly for ever. Keeping the registration means
/// every later pass dispatches nothing and reports the same descriptor
/// again, so the registration goes on the pass that first sees it refused.
#[test]
fn a_descriptor_the_kernel_refuses_is_dropped_rather_than_polled_for_ever() {
    let run_loop = HostRunLoop::new();
    let handler = ComWrapper::new(RecordingEventHandler::default());
    let raw = handler
        .as_com_ref::<IEventHandler>()
        .expect("the fake handler implements IEventHandler")
        .as_ptr();

    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.register_event_handler(raw, NEVER_OPEN_DESCRIPTOR) },
        kResultOk
    );

    assert_eq!(run_loop.service_file_descriptors(), 0);

    assert_eq!(
        // SAFETY: `raw` borrows a live handler this test owns.
        unsafe { run_loop.unregister_event_handler(raw) },
        kResultFalse,
        "the refused descriptor's registration must already be gone"
    );
    assert!(
        handler
            .woken_for
            .lock()
            .expect("descriptor log mutex")
            .is_empty(),
        "a descriptor that was never open has nothing for a handler to read"
    );
}

/// The whole point of the registration: an editor's timers and descriptors
/// are serviced by the host's own UI loop, and a pass that skipped a
/// registered loop would leave that editor frozen on screen.
#[test]
fn an_open_editors_run_loop_is_serviced_by_the_host_pump() {
    let run_loop = Arc::new(HostRunLoop::new());
    let handler = ComWrapper::new(CountingTimerHandler::default());
    let raw = handler
        .as_com_ref::<ITimerHandler>()
        .expect("the fake handler implements ITimerHandler")
        .as_ptr();
    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.register_timer(raw, 0) }, kResultOk);

    let registration = register_editor_run_loop(Arc::clone(&run_loop));
    std::thread::sleep(MIN_TIMER_INTERVAL * 4);
    service_editor_run_loops();

    assert!(
        handler.wakes.load(Ordering::Acquire) > 0,
        "a registered editor's timer must fire on the host's pump"
    );
    drop(registration);
}

/// A closed editor's handlers are released, so a pass that still reached
/// them would be calling into an object the editor has finished with.
#[test]
fn a_closed_editors_run_loop_is_no_longer_pumped() {
    let run_loop = Arc::new(HostRunLoop::new());
    let handler = ComWrapper::new(CountingTimerHandler::default());
    let raw = handler
        .as_com_ref::<ITimerHandler>()
        .expect("the fake handler implements ITimerHandler")
        .as_ptr();
    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.register_timer(raw, 0) }, kResultOk);

    drop(register_editor_run_loop(Arc::clone(&run_loop)));
    let wakes_at_close = handler.wakes.load(Ordering::Acquire);

    std::thread::sleep(MIN_TIMER_INTERVAL * 4);
    service_editor_run_loops();

    assert_eq!(
        handler.wakes.load(Ordering::Acquire),
        wakes_at_close,
        "an editor that gave up its registration must not be serviced again"
    );
}

/// Unregistering something that was never registered has removed nothing,
/// and saying `kResultOk` would claim otherwise.
#[test]
fn unregistering_an_unknown_handler_reports_that_nothing_was_removed() {
    let run_loop = HostRunLoop::new();
    let timer = ComWrapper::new(CountingTimerHandler::default());
    let raw = timer
        .as_com_ref::<ITimerHandler>()
        .expect("the fake handler implements ITimerHandler")
        .as_ptr();

    // SAFETY: `raw` borrows a live handler this test owns.
    assert_eq!(unsafe { run_loop.unregister_timer(raw) }, kResultFalse);
}
