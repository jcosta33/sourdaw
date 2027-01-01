use crate::vst3_host::{tuid_matches, write_string128, Vst3AttributeList, Vst3Message};
use std::ffi::c_void;
use vst3::Steinberg::Linux::IRunLoop;
use vst3::Steinberg::Vst::{
    IAttributeList, IComponentHandler, IComponentHandler2, IHostApplication, IHostApplicationTrait,
    IMessage, IParamValueQueue, IParameterChanges, IPlugInterfaceSupport,
    IPlugInterfaceSupportTrait, String128,
};
use vst3::Steinberg::{
    kInvalidArgument, kNotImplemented, kResultFalse, kResultOk, tresult, FUnknown, IBStream,
    IPlugFrame, IPlugView, TUID,
};
use vst3::{Class, ComWrapper, Interface};

// ── IHostApplication / IPlugInterfaceSupport ────────────────────────────

static HOST_NAME: &str = "Sourdaw";

/// The host object a component and a controller are `initialize`d with.
///
/// It is also the only allocator a plugin has for the shared objects the format
/// lets it ask for. `IMessage` is the one that matters: a component that cannot
/// allocate a message cannot say anything to its controller at all, so refusing
/// `createInstance` outright would silently disable every plugin that
/// communicates between its two halves.
pub struct Vst3HostApplication;

impl Class for Vst3HostApplication {
    type Interfaces = (IHostApplication, IPlugInterfaceSupport);
}

impl IHostApplicationTrait for Vst3HostApplication {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        if name.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `name` was null-checked above; the IHostApplication contract has
        // the plugin pass a writable `String128` that outlives this call.
        let name = unsafe { &mut *name };
        write_string128(name, HOST_NAME);
        kResultOk
    }

    /// Creates the two classes the format has a host create on a plugin's
    /// behalf, `IMessage` and `IAttributeList`, typed as the interface `iid`
    /// names. The created object holds one reference, the caller's.
    unsafe fn createInstance(
        &self,
        cid: *mut TUID,
        iid: *mut TUID,
        obj: *mut *mut c_void,
    ) -> tresult {
        if cid.is_null() || iid.is_null() || obj.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `obj` was null-checked above and is the plugin's writable
        // out-parameter for this call.
        unsafe { *obj = std::ptr::null_mut() };
        // SAFETY: `cid` was null-checked above and points at the plugin's TUID,
        // alive for this call.
        let cid = unsafe { &*cid };
        let created = if tuid_matches(cid, &IMessage::IID) {
            ComWrapper::new(Vst3Message::default()).to_com_ptr::<FUnknown>()
        } else if tuid_matches(cid, &IAttributeList::IID) {
            ComWrapper::new(Vst3AttributeList::default()).to_com_ptr::<FUnknown>()
        } else {
            None
        };
        let Some(created) = created else {
            return kNotImplemented;
        };
        // `queryInterface` takes the caller's reference on success; dropping
        // `created` then releases the construction reference, which frees the
        // object when the caller asked for an interface it does not have.
        let unknown = created.as_ptr();
        // SAFETY: `created` owns a live object, so `unknown` and its vtable are
        // valid for as long as `created` lives, which is to the end of this fn.
        let vtbl = unsafe { (*unknown).vtbl };
        // SAFETY: `vtbl` was just read from the live object above.
        let query_interface = unsafe { (*vtbl).queryInterface };
        // SAFETY: `iid` and `obj` were null-checked above and are the plugin's
        // valid TUID and out-parameter; `unknown` is live (see above).
        unsafe { query_interface(unknown, iid, obj) }
    }
}

impl IPlugInterfaceSupportTrait for Vst3HostApplication {
    /// Answered from the list of interfaces this host actually implements.
    ///
    /// A host that answers `kResultTrue` to everything is telling plugins to
    /// take paths it cannot serve; one that answers `kNotImplemented` is telling
    /// them nothing. Both are worse than the list. `IWaylandHost` and
    /// `IWaylandFrame` are absent because this host has no Wayland embedding
    /// path, and claiming them would send a plugin down a route that ends in a
    /// host with no surface to attach to.
    unsafe fn isPlugInterfaceSupported(&self, _iid: *const TUID) -> tresult {
        if _iid.is_null() {
            return kInvalidArgument;
        }
        let supported = [
            IComponentHandler::IID,
            IComponentHandler2::IID,
            IHostApplication::IID,
            IPlugInterfaceSupport::IID,
            IParameterChanges::IID,
            IParamValueQueue::IID,
            IMessage::IID,
            IAttributeList::IID,
            IBStream::IID,
            // The editor path: the host hosts an `IPlugView` and gives it an
            // `IPlugFrame` of its own (`crate::vst3_editor`).
            IPlugView::IID,
            IPlugFrame::IID,
        ];
        // SAFETY: `_iid` was null-checked above and points at the plugin's TUID,
        // alive for this call.
        let iid = unsafe { &*_iid };
        if supported
            .iter()
            .any(|candidate| tuid_matches(iid, candidate))
        {
            return kResultOk;
        }
        // Only Linux advertises a run loop, for the same reason the frame only
        // answers `queryInterface` for one there.
        if cfg!(target_os = "linux") && tuid_matches(iid, &IRunLoop::IID) {
            return kResultOk;
        }
        kResultFalse
    }
}
