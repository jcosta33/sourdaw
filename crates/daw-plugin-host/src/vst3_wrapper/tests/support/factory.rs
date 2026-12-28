//! Fake plugin factory and its class table.

use super::super::*;

// ── The fake factory ────────────────────────────────────────────────────

pub(in crate::vst3_wrapper::tests) struct FakeFactory {
    pub(in crate::vst3_wrapper::tests) state: Arc<FakeState>,
}

impl Class for FakeFactory {
    type Interfaces = (IPluginFactory3,);
}

/// # Safety
/// `value` is null or points to at least 16 readable bytes (a class id).
pub(in crate::vst3_wrapper::tests) unsafe fn tuid_from_fid(value: FIDString) -> Option<TUID> {
    if value.is_null() {
        return None;
    }
    let mut id: TUID = [0; 16];
    // SAFETY: `value` is non-null with 16 readable bytes per this fn's contract, and
    // `id` is a local 16-element array, so the regions are valid and cannot overlap.
    unsafe { ptr::copy_nonoverlapping(value, id.as_mut_ptr(), 16) };
    Some(id)
}

pub(in crate::vst3_wrapper::tests) fn same_tuid(left: &TUID, right: &TUID) -> bool {
    left.iter().zip(right.iter()).all(|(a, b)| a == b)
}

impl IPluginFactoryTrait for FakeFactory {
    unsafe fn getFactoryInfo(&self, info: *mut PFactoryInfo) -> tresult {
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is non-null (checked above) and the host's writable `PFactoryInfo` for this call.
        write_char8(unsafe { &mut (*info).vendor }, "Fake Audio");
        kResultOk
    }

    unsafe fn countClasses(&self) -> int32 {
        4
    }

    unsafe fn getClassInfo(&self, index: int32, info: *mut PClassInfo) -> tresult {
        let Some(entry) = class_entry(index) else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is non-null (checked above) and the host's writable `PClassInfo` for this call.
        unsafe { (*info).cid = entry.cid };
        // SAFETY: as above.
        unsafe { (*info).cardinality = 0x7FFF_FFFF };
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).category }, entry.category);
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).name }, entry.name);
        kResultOk
    }

    unsafe fn createInstance(
        &self,
        cid: FIDString,
        _iid: FIDString,
        obj: *mut *mut std::ffi::c_void,
    ) -> tresult {
        // SAFETY: `cid` is the host's class-id argument: null or a pointer to 16 bytes.
        let Some(cid) = (unsafe { tuid_from_fid(cid) }) else {
            return kInvalidArgument;
        };
        if obj.is_null() {
            return kInvalidArgument;
        }
        let state = Arc::clone(&self.state);
        // The instrument class is the same object as the combined one: only its
        // factory row differs, which is exactly what the host reads it for.
        let pointer = if same_tuid(&cid, &COMBINED_CID) || same_tuid(&cid, &INSTRUMENT_CID) {
            ComWrapper::new(FakeCombined { state })
                .to_com_ptr::<IComponent>()
                .map(|component| component.into_raw() as *mut std::ffi::c_void)
        } else if same_tuid(&cid, &SPLIT_COMPONENT_CID) {
            ComWrapper::new(FakeSplitComponent { state })
                .to_com_ptr::<IComponent>()
                .map(|component| component.into_raw() as *mut std::ffi::c_void)
        } else if same_tuid(&cid, &PROCESSOR_ONLY_CID) {
            ComWrapper::new(FakeProcessorOnly { state })
                .to_com_ptr::<IComponent>()
                .map(|component| component.into_raw() as *mut std::ffi::c_void)
        } else if same_tuid(&cid, &SPLIT_CONTROLLER_CID) {
            ComWrapper::new(FakeController { state })
                .to_com_ptr::<IEditController>()
                .map(|controller| controller.into_raw() as *mut std::ffi::c_void)
        } else {
            None
        };
        let Some(pointer) = pointer else {
            return kNoInterface;
        };
        // SAFETY: `obj` is non-null (checked above) and the host's writable out-parameter.
        unsafe { *obj = pointer };
        kResultOk
    }
}

impl IPluginFactory2Trait for FakeFactory {
    unsafe fn getClassInfo2(&self, index: int32, info: *mut PClassInfo2) -> tresult {
        let Some(entry) = class_entry(index) else {
            return kInvalidArgument;
        };
        if info.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `info` is non-null (checked above) and the host's writable `PClassInfo2` for this call.
        unsafe { (*info).cid = entry.cid };
        // SAFETY: as above.
        unsafe { (*info).cardinality = 0x7FFF_FFFF };
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).category }, entry.category);
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).name }, entry.name);
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).vendor }, "Fake Audio");
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).version }, "3.2.1");
        // SAFETY: as above.
        write_char8(unsafe { &mut (*info).subCategories }, entry.sub_categories);
        kResultOk
    }
}

impl IPluginFactory3Trait for FakeFactory {
    unsafe fn getClassInfoUnicode(&self, _index: int32, _info: *mut PClassInfoW) -> tresult {
        kNotImplemented
    }

    unsafe fn setHostContext(&self, _context: *mut FUnknown) -> tresult {
        kResultOk
    }
}

/// One factory row: the class id, its VST3 category, its name, and the
/// pipe-separated sub-categories `getClassInfo2` publishes for it.
pub(in crate::vst3_wrapper::tests) struct ClassEntry {
    pub(in crate::vst3_wrapper::tests) cid: TUID,
    pub(in crate::vst3_wrapper::tests) category: &'static str,
    pub(in crate::vst3_wrapper::tests) name: &'static str,
    pub(in crate::vst3_wrapper::tests) sub_categories: &'static str,
}

pub(in crate::vst3_wrapper::tests) fn class_entry(index: int32) -> Option<ClassEntry> {
    match index {
        0 => Some(ClassEntry {
            cid: COMBINED_CID,
            category: "Audio Module Class",
            name: "Fake Combined",
            sub_categories: "Fx|Reverb",
        }),
        1 => Some(ClassEntry {
            cid: SPLIT_COMPONENT_CID,
            category: "Audio Module Class",
            name: "Fake Split",
            sub_categories: "Fx|Reverb",
        }),
        2 => Some(ClassEntry {
            cid: SPLIT_CONTROLLER_CID,
            category: "Component Controller Class",
            name: "Fake Split Controller",
            sub_categories: "Fx|Reverb",
        }),
        3 => Some(ClassEntry {
            cid: INSTRUMENT_CID,
            category: "Audio Module Class",
            name: "Fake Instrument",
            sub_categories: "Instrument|Synth",
        }),
        _ => None,
    }
}

pub(in crate::vst3_wrapper::tests) fn write_char8(target: &mut [char8], value: &str) {
    let mut written = 0;
    for (slot, byte) in target.iter_mut().zip(value.bytes()) {
        *slot = byte as char8;
        written += 1;
    }
    if written < target.len() {
        target[written] = 0;
    }
}
