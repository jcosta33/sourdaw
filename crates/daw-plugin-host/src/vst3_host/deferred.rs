use crate::vst3_host::{SLOT_EMPTY, SLOT_READY, SLOT_WRITING};
use std::sync::atomic::{AtomicBool, AtomicPtr, AtomicU8, Ordering};
use vst3::ComPtr;
use vst3::Steinberg::Vst::IMessage;

/// The most off-thread `IConnectionPoint` messages the host will hold for the
/// control path to deliver.
const MAX_DEFERRED_MESSAGES: usize = 32;

// ── Deferred connection-point messages ──────────────────────────────────

/// One `IConnectionPoint::notify` the host accepted on a thread that must not
/// deliver it.
///
/// The SDK's own connection proxy drops these. A silent drop is indistinguishable
/// from a plugin bug — the component believes it told the controller something —
/// so they are held here and delivered by the control path instead.
struct DeferredMessage {
    message: AtomicPtr<IMessage>,
    /// True when the message is bound for the controller, false for the
    /// component. A message must arrive at the peer of whoever raised it.
    to_controller: AtomicBool,
    state: AtomicU8,
}

impl DeferredMessage {
    fn new() -> Self {
        Self {
            message: AtomicPtr::new(std::ptr::null_mut()),
            to_controller: AtomicBool::new(false),
            state: AtomicU8::new(SLOT_EMPTY),
        }
    }
}

/// Where a deferred message is going.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MessageTarget {
    Component,
    Controller,
}

/// A message the control path took ownership of, with its destination.
pub struct PendingMessage {
    pub target: MessageTarget,
    pub message: ComPtr<IMessage>,
}

pub(super) struct DeferredMessageQueue {
    slots: [DeferredMessage; MAX_DEFERRED_MESSAGES],
}

impl DeferredMessageQueue {
    pub(super) fn new() -> Self {
        Self {
            slots: std::array::from_fn(|_| DeferredMessage::new()),
        }
    }

    pub(super) fn defer(&self, target: MessageTarget, message: ComPtr<IMessage>) -> bool {
        for slot in &self.slots {
            if slot
                .state
                .compare_exchange(
                    SLOT_EMPTY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            slot.to_controller
                .store(target == MessageTarget::Controller, Ordering::Relaxed);
            slot.message.store(message.into_raw(), Ordering::Relaxed);
            slot.state.store(SLOT_READY, Ordering::Release);
            return true;
        }
        false
    }

    pub(super) fn take(&self) -> Vec<PendingMessage> {
        let mut taken = Vec::new();
        for slot in &self.slots {
            if slot
                .state
                .compare_exchange(
                    SLOT_READY,
                    SLOT_WRITING,
                    Ordering::Acquire,
                    Ordering::Relaxed,
                )
                .is_err()
            {
                continue;
            }
            let raw = slot.message.swap(std::ptr::null_mut(), Ordering::Relaxed);
            let target = if slot.to_controller.load(Ordering::Relaxed) {
                MessageTarget::Controller
            } else {
                MessageTarget::Component
            };
            slot.state.store(SLOT_EMPTY, Ordering::Release);
            // SAFETY: `raw` is null or the pointer `defer_message` stored from
            // `ComPtr::into_raw`, which carries one reference; the READY->WRITING
            // exchange above and the swap to null mean this call alone adopts it.
            if let Some(message) = unsafe { ComPtr::from_raw(raw) } {
                taken.push(PendingMessage { target, message });
            }
        }
        taken
    }
}

impl Drop for DeferredMessageQueue {
    fn drop(&mut self) {
        // Undelivered messages still hold a reference each. Taking them here
        // releases those references rather than leaking one per message.
        let _ = self.take();
    }
}
