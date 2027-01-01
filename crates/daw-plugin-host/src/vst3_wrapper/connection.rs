//! Host-owned COM connection-point proxies.

use super::*;

// ---------------------------------------------------------------------------
// Host-owned connection proxies
// ---------------------------------------------------------------------------

/// The host object one half of a split plugin is connected to.
///
/// VST3 delivers an `IMessage` by calling `notify` on the peer's connection
/// point, which runs the peer's code on whichever thread raised the message. A
/// processor reporting a meter level from inside `process` would therefore run
/// controller code on the audio thread. The host takes that decision instead:
/// every message is parked here with the half it is bound for, and the control
/// path delivers it.
pub(super) struct Vst3ConnectionProxy {
    state: Arc<Vst3HostState>,
    /// The half a message arriving here is bound for — the *peer* of whichever
    /// half was handed this proxy.
    peer: MessageTarget,
}

impl Class for Vst3ConnectionProxy {
    type Interfaces = (IConnectionPoint,);
}

impl IConnectionPointTrait for Vst3ConnectionProxy {
    /// The host connected both ends itself, so a plugin connecting back tells
    /// this proxy nothing it does not already hold.
    unsafe fn connect(&self, other: *mut IConnectionPoint) -> tresult {
        if other.is_null() {
            return kInvalidArgument;
        }
        kResultOk
    }

    unsafe fn disconnect(&self, _other: *mut IConnectionPoint) -> tresult {
        kResultOk
    }

    unsafe fn notify(&self, message: *mut IMessage) -> tresult {
        // SAFETY: `IConnectionPoint::notify` passes null, which `from_raw` maps to
        // `None`, or a message the plugin keeps alive for this call; it is
        // retained before the call returns.
        let Some(message) = (unsafe { ComRef::from_raw(message) }) else {
            return kInvalidArgument;
        };
        if self.state.defer_message(self.peer, message.to_com_ptr()) {
            return kResultOk;
        }
        // The deferral buffer is full. Reported rather than swallowed: a half
        // that believes it told the other something it never did is a bug with
        // no symptom of its own.
        kResultFalse
    }
}

/// The pair of proxies one split plugin is wired through.
pub(super) struct ConnectionProxyPair {
    /// Handed to the component; anything arriving is bound for the controller.
    pub(super) for_component: ComPtr<IConnectionPoint>,
    /// Handed to the controller; anything arriving is bound for the component.
    pub(super) for_controller: ComPtr<IConnectionPoint>,
}

impl ConnectionProxyPair {
    pub(super) fn new(state: Arc<Vst3HostState>) -> Option<Self> {
        Some(Self {
            for_component: ComWrapper::new(Vst3ConnectionProxy {
                state: Arc::clone(&state),
                peer: MessageTarget::Controller,
            })
            .to_com_ptr()?,
            for_controller: ComWrapper::new(Vst3ConnectionProxy {
                state,
                peer: MessageTarget::Component,
            })
            .to_com_ptr()?,
        })
    }
}
