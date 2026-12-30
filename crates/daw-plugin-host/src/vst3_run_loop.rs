//! The `IRunLoop` a VST3 editor is given on X11.
//!
//! On Linux a VST3 editor does not run at all unless the host answers
//! `IPlugFrame::queryInterface(IRunLoop)`: the plugin has no event loop of its
//! own there, so it hands the host the file descriptor of its X11 connection and
//! the timers its animation needs, and waits to be called back. A host that
//! refuses the query leaves an attached editor that never draws and never
//! responds.
//!
//! `IRunLoop` exists so those callbacks run on the host's UI event loop — the
//! thread that owns the editor's X11 window — so that is where they run. A
//! [`HostRunLoop`] is the registry and the dispatcher for one editor;
//! [`service_editor_run_loops`] is one pass over every open editor's, and the
//! shell calls it from its own event loop.
//!
//! A pass therefore never waits: it fires the timers that are due, hands each
//! readable descriptor to its handler, and returns. The thread it runs on is
//! the one that has to keep drawing, so what paces the loop is the shell's own
//! turn rate rather than anything decided here — which is also the ceiling on
//! how fast a plugin's timer can be served.
//!
//! Nothing here is reachable from the audio thread.

use std::collections::HashSet;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use vst3::Steinberg::Linux::{
    FileDescriptor, IEventHandler, IEventHandlerTrait, ITimerHandler, ITimerHandlerTrait,
    TimerInterval,
};
use vst3::Steinberg::{kInvalidArgument, kResultFalse, kResultOk, tresult};
use vst3::{ComPtr, ComRef};

use crate::editor_run_loop::{poll_now, ServicedRunLoop};
pub use crate::editor_run_loop::{
    register_editor_run_loop, service_editor_run_loops, EditorRunLoopRegistration,
};
use crate::vst3_editor::com_identity;

/// The floor a plugin's requested timer interval is held to.
///
/// A plugin asking for a 0 ms timer is asking to be called as fast as the host
/// can manage, which on a shared machine is a spin. Every established host
/// clamps; 1 ms is below any editor's real animation rate.
const MIN_TIMER_INTERVAL: Duration = Duration::from_millis(1);

/// One editor file descriptor and the handler waiting on it.
struct EventHandlerRegistration {
    handler: ComPtr<IEventHandler>,
    identity: HandlerIdentity,
    descriptor: FileDescriptor,
}

/// One editor timer.
struct TimerRegistration {
    handler: ComPtr<ITimerHandler>,
    identity: HandlerIdentity,
    interval: Duration,
    due: Instant,
}

/// The address of a handler's `FUnknown`, which is where COM defines identity.
///
/// Recorded at registration and compared on unregistration, because a plugin is
/// entitled to hand `unregister` a different interface pointer to the same
/// object than `register` was given — multiple inheritance alone produces one —
/// and comparing the interface pointers would leave the handler registered for
/// ever, firing into an editor that has finished with it.
///
/// Kept as a number rather than a pointer so it compares without dereferencing
/// anything and leaves the registry thread-safe.
type HandlerIdentity = usize;

/// One event-handler registration, named by what does not change under it: the
/// handler's identity and the descriptor it was registered on. The pair, not the
/// descriptor alone, because a descriptor number is reused as soon as it is
/// closed and the same handler may watch more than one.
type DeadRegistration = (HandlerIdentity, FileDescriptor);

/// Ask an interface pointer for the object behind it.
///
/// A `queryInterface` call into plugin code, so every caller takes it before
/// locking the registry and stores the answer — the lock is never held across a
/// call the plugin implements.
///
/// # Safety
/// `pointer` is an argument of an `IRunLoop` call, so it is either null or a
/// live interface of the named type.
unsafe fn handler_identity<I: vst3::Interface>(pointer: *mut I) -> Option<HandlerIdentity> {
    // SAFETY: this fn's contract is `com_identity`'s: `pointer` is null or a
    // live interface of type `I`.
    unsafe { com_identity(pointer) }.map(|identity| identity as HandlerIdentity)
}

#[derive(Default)]
struct Registry {
    event_handlers: Vec<EventHandlerRegistration>,
    timers: Vec<TimerRegistration>,
}

/// The registered editor descriptors and timers, and the dispatch that services
/// them.
#[derive(Default)]
pub struct HostRunLoop {
    registry: Mutex<Registry>,
}

impl HostRunLoop {
    pub fn new() -> Self {
        Self::default()
    }

    /// Take ownership of a raw plugin-supplied interface pointer.
    ///
    /// The plugin hands a borrowed pointer and keeps its own reference; the host
    /// retains for as long as it holds the registration, which is what `ComRef`
    /// to `ComPtr` does.
    ///
    /// # Safety
    /// `pointer` is the argument of an `IRunLoop` call, so it is either null or
    /// a live interface of the named type.
    unsafe fn retain<I: vst3::Interface>(pointer: *mut I) -> Option<ComPtr<I>> {
        // SAFETY: by this fn's contract `pointer` is null (which `from_raw`
        // maps to `None`) or a live `I` the plugin keeps alive for the call.
        unsafe { ComRef::from_raw(pointer) }.map(|borrowed| borrowed.to_com_ptr())
    }

    /// # Safety
    /// `handler` is the pointer the plugin passed to `registerEventHandler`.
    pub unsafe fn register_event_handler(
        &self,
        handler: *mut IEventHandler,
        descriptor: FileDescriptor,
    ) -> tresult {
        if descriptor < 0 {
            return kInvalidArgument;
        }
        // SAFETY: `handler` is the `registerEventHandler` argument (this fn's
        // contract), so null or a live `IEventHandler`, as `retain` requires.
        let Some(handler) = (unsafe { Self::retain(handler) }) else {
            return kInvalidArgument;
        };
        // SAFETY: the pointer is non-null and kept alive by the `ComPtr`
        // reference `retain` just took.
        let Some(identity) = (unsafe { handler_identity(handler.as_ptr()) }) else {
            return kInvalidArgument;
        };
        let mut registry = self.lock();
        registry.event_handlers.push(EventHandlerRegistration {
            handler,
            identity,
            descriptor,
        });
        kResultOk
    }

    /// # Safety
    /// `handler` is the pointer the plugin passed to `unregisterEventHandler`.
    pub unsafe fn unregister_event_handler(&self, handler: *mut IEventHandler) -> tresult {
        // SAFETY: `handler` is the `unregisterEventHandler` argument (this fn's
        // contract), so null or a live `IEventHandler` for the call.
        let Some(identity) = (unsafe { handler_identity(handler) }) else {
            return kInvalidArgument;
        };
        let mut registry = self.lock();
        let before = registry.event_handlers.len();
        registry
            .event_handlers
            .retain(|registration| registration.identity != identity);
        removal_result(before, registry.event_handlers.len())
    }

    /// # Safety
    /// `handler` is the pointer the plugin passed to `registerTimer`.
    pub unsafe fn register_timer(
        &self,
        handler: *mut ITimerHandler,
        milliseconds: TimerInterval,
    ) -> tresult {
        // SAFETY: `handler` is the `registerTimer` argument (this fn's
        // contract), so null or a live `ITimerHandler`, as `retain` requires.
        let Some(handler) = (unsafe { Self::retain(handler) }) else {
            return kInvalidArgument;
        };
        // SAFETY: the pointer is non-null and kept alive by the `ComPtr`
        // reference `retain` just took.
        let Some(identity) = (unsafe { handler_identity(handler.as_ptr()) }) else {
            return kInvalidArgument;
        };
        let interval = Duration::from_millis(milliseconds).max(MIN_TIMER_INTERVAL);
        let mut registry = self.lock();
        registry.timers.push(TimerRegistration {
            handler,
            identity,
            interval,
            due: Instant::now() + interval,
        });
        kResultOk
    }

    /// # Safety
    /// `handler` is the pointer the plugin passed to `unregisterTimer`.
    pub unsafe fn unregister_timer(&self, handler: *mut ITimerHandler) -> tresult {
        // SAFETY: `handler` is the `unregisterTimer` argument (this fn's
        // contract), so null or a live `ITimerHandler` for the call.
        let Some(identity) = (unsafe { handler_identity(handler) }) else {
            return kInvalidArgument;
        };
        let mut registry = self.lock();
        let before = registry.timers.len();
        registry
            .timers
            .retain(|registration| registration.identity != identity);
        removal_result(before, registry.timers.len())
    }

    /// Fire every timer due at `now` and return how many fired.
    ///
    /// The handlers are taken out from under the lock before any of them is
    /// called: `onTimer` is editor code, and an editor that registers or
    /// unregisters from inside its own callback would otherwise deadlock against
    /// the registry it is already inside.
    pub fn service_timers(&self, now: Instant) -> usize {
        let due = {
            let mut registry = self.lock();
            let mut due = Vec::new();
            for timer in registry.timers.iter_mut() {
                if timer.due > now {
                    continue;
                }
                // Scheduled from `now` rather than from the missed deadline, so a
                // pass that ran late does not then fire the same timer repeatedly
                // to catch up.
                timer.due = now + timer.interval;
                due.push(timer.handler.clone());
            }
            due
        };

        for handler in &due {
            // SAFETY: the handler is retained by this registration and the call
            // is made off the audio thread.
            unsafe { handler.onTimer() };
        }
        due.len()
    }

    /// One pass of the loop: fire every timer that is due, then hand each
    /// readable descriptor to its handler. Returns how many handlers were
    /// called.
    ///
    /// Never waits. This runs on the shell's UI thread, so a pass that blocked
    /// would stop the editor it is servicing from drawing.
    pub fn service_once(&self) -> usize {
        self.service_timers(Instant::now()) + self.service_file_descriptors()
    }

    /// Hand every registered descriptor that is readable right now to its
    /// handler. Returns how many handlers were called.
    ///
    /// Handlers are taken out from under the lock for the same reason timers
    /// are, and the registry is read again after the poll: a descriptor
    /// unregistered from inside a handler may already be closed, and its number
    /// reused by something else in this process.
    pub fn service_file_descriptors(&self) -> usize {
        let watched = self.watched_descriptors();
        if watched.is_empty() {
            return 0;
        }

        let polled = poll_descriptors(&watched);
        // Which registrations the dead descriptors belong to is settled before
        // the dispatch, and the dispatch's own wakes decide nothing about it.
        let doomed = self.registrations_on(&polled.dead);
        // Woken first, forgotten second. A descriptor that hung up is in both
        // sets, and forgetting its registration first would take the handler out
        // of the registry the dispatch reads — swallowing the very last wake a
        // dying connection is owed.
        let dispatched = self.dispatch_ready(&polled.ready);
        self.drop_registrations(&doomed);
        dispatched
    }

    fn watched_descriptors(&self) -> Vec<FileDescriptor> {
        let registry = self.lock();
        registry
            .event_handlers
            .iter()
            .map(|registration| registration.descriptor)
            .collect()
    }

    /// Call every handler still registered on a ready descriptor.
    ///
    /// Every one of them: two handlers may share a descriptor, and waking only
    /// the first leaves the second's editor deaf for as long as both are
    /// registered.
    fn dispatch_ready(&self, ready: &HashSet<FileDescriptor>) -> usize {
        if ready.is_empty() {
            return 0;
        }
        let due: Vec<(ComPtr<IEventHandler>, FileDescriptor)> = {
            let registry = self.lock();
            registry
                .event_handlers
                .iter()
                .filter(|registration| ready.contains(&registration.descriptor))
                .map(|registration| (registration.handler.clone(), registration.descriptor))
                .collect()
        };

        for (handler, descriptor) in &due {
            // SAFETY: the handler is retained by this registration and the call
            // is made off the audio thread.
            unsafe { handler.onFDIsSet(*descriptor) };
        }
        due.len()
    }

    /// Which registrations are on these descriptors right now.
    ///
    /// Named rather than counted, because a descriptor number is not a lasting
    /// name for anything: the moment one is closed the kernel is free to hand
    /// the same number back for the next thing opened.
    fn registrations_on(&self, descriptors: &HashSet<FileDescriptor>) -> HashSet<DeadRegistration> {
        if descriptors.is_empty() {
            return HashSet::new();
        }
        let registry = self.lock();
        registry
            .event_handlers
            .iter()
            .filter(|registration| descriptors.contains(&registration.descriptor))
            .map(|registration| (registration.identity, registration.descriptor))
            .collect()
    }

    /// Forget exactly these registrations, because the descriptors they are on
    /// will never be readable again. Keeping one is not politeness: its
    /// `revents` are sticky, so every later `poll` returns immediately on it.
    ///
    /// By registration, never by descriptor number. A plugin is entitled to act
    /// on the wake it was just given: unregister, close the connection,
    /// reconnect, and register a new handler — and the reconnection is handed
    /// the lowest free descriptor number, which is the one it just released.
    /// Forgetting by number would retain that new registration out and leave the
    /// reconnected editor silently deaf.
    fn drop_registrations(&self, doomed: &HashSet<DeadRegistration>) {
        if doomed.is_empty() {
            return;
        }
        let mut registry = self.lock();
        registry.event_handlers.retain(|registration| {
            !doomed.contains(&(registration.identity, registration.descriptor))
        });
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.registry
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

/// `kResultOk` when something was removed, `kResultFalse` when the handler was
/// not registered. VST3 callers treat a false here as "already gone", which is
/// the truth, where `kResultOk` would claim a removal that never happened.
fn removal_result(before: usize, after: usize) -> tresult {
    if after < before {
        kResultOk
    } else {
        kResultFalse
    }
}

/// What one `poll` said about the descriptors it was given.
#[derive(Debug, Default, PartialEq, Eq)]
struct PolledDescriptors {
    /// Readable, or ended and owed one last wake.
    ready: HashSet<FileDescriptor>,
    /// Will never be readable again, and must not be polled again.
    dead: HashSet<FileDescriptor>,
}

/// Ask which of `descriptors` are readable right now, and which of them have
/// ended.
fn poll_descriptors(descriptors: &[FileDescriptor]) -> PolledDescriptors {
    let mut poll_fds: Vec<libc::pollfd> = descriptors
        .iter()
        .map(|descriptor| libc::pollfd {
            fd: *descriptor,
            events: libc::POLLIN,
            revents: 0,
        })
        .collect();

    if !poll_now(&mut poll_fds) {
        return PolledDescriptors::default();
    }

    let mut polled = PolledDescriptors::default();
    for poll_fd in &poll_fds {
        // `POLLNVAL` is the kernel refusing the descriptor outright — it is not
        // open in this process. There is nothing for a handler to read and
        // nothing to wake it about, and polling it again returns instantly, so
        // it is dropped without a wake.
        if poll_fd.revents & libc::POLLNVAL != 0 {
            polled.dead.insert(poll_fd.fd);
            continue;
        }
        if poll_fd.revents & libc::POLLIN != 0 {
            polled.ready.insert(poll_fd.fd);
        }
        // `POLLERR`/`POLLHUP` earn one last wake: a plugin whose connection died
        // has to be told, and it learns that from the read it makes in its own
        // handler. Silently withholding the wake leaves it waiting forever. They
        // are also the end of the descriptor and they are sticky, so the
        // registration goes with the wake rather than reporting for ever.
        if poll_fd.revents & (libc::POLLERR | libc::POLLHUP) != 0 {
            polled.ready.insert(poll_fd.fd);
            polled.dead.insert(poll_fd.fd);
        }
    }
    polled
}

impl ServicedRunLoop for HostRunLoop {
    fn service_once(&self) -> usize {
        HostRunLoop::service_once(self)
    }
}

#[cfg(test)]
mod tests;
