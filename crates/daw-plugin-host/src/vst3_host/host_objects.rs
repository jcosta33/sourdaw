use std::collections::BTreeMap;
use std::ffi::{c_void, CStr, CString};
use std::sync::Mutex;
use vst3::Steinberg::Vst::{
    IAttributeList, IAttributeListTrait, IAttributeList_::AttrID, IMessage, IMessageTrait,
};
use vst3::Steinberg::{kInvalidArgument, kResultFalse, kResultOk, tresult, uint32, FIDString};
use vst3::{Class, ComWrapper};

// ── Host-provided IMessage / IAttributeList ─────────────────────────────

#[derive(Clone)]
enum AttributeValue {
    Int(i64),
    Float(f64),
    String(Vec<u16>),
    /// Boxed so the bytes `getBinary` points into never move while the
    /// attribute is stored, however the map around them changes.
    Binary(Box<[u8]>),
}

/// The host's `IAttributeList`, handed out as part of an `IMessage` or created
/// standalone through `IHostApplication::createInstance`.
///
/// Locks, and cannot not: it is a keyed map the plugin writes and reads through
/// a shared reference, and both halves of the plugin may hold one at once. The
/// thread it is touched from is the plugin's choice — whichever one composed or
/// read the message — so this is not on Sourdaw's audio path but may be on the
/// plugin's, which is why VST3 tells a plugin to compose messages elsewhere.
/// Delivery is separate and always lands on the control path; see
/// [`crate::vst3_host::Vst3HostState::take_deferred_messages`].
#[derive(Default)]
pub struct Vst3AttributeList {
    entries: Mutex<BTreeMap<Vec<u8>, AttributeValue>>,
}

impl Class for Vst3AttributeList {
    type Interfaces = (IAttributeList,);
}

fn attribute_key(id: AttrID) -> Option<Vec<u8>> {
    if id.is_null() {
        return None;
    }
    // SAFETY: `id` was null-checked above; the IAttributeList contract has the
    // plugin pass a NUL-terminated `AttrID` string that outlives this call.
    Some(unsafe { CStr::from_ptr(id) }.to_bytes().to_vec())
}

impl Vst3AttributeList {
    fn set(&self, id: AttrID, value: AttributeValue) -> tresult {
        let Some(key) = attribute_key(id) else {
            return kInvalidArgument;
        };
        let Ok(mut entries) = self.entries.lock() else {
            return kInvalidArgument;
        };
        entries.insert(key, value);
        kResultOk
    }

    fn get(&self, id: AttrID) -> Option<AttributeValue> {
        let key = attribute_key(id)?;
        let entries = self.entries.lock().ok()?;
        entries.get(&key).cloned()
    }
}

impl IAttributeListTrait for Vst3AttributeList {
    unsafe fn setInt(&self, id: AttrID, value: i64) -> tresult {
        self.set(id, AttributeValue::Int(value))
    }

    unsafe fn getInt(&self, id: AttrID, value: *mut i64) -> tresult {
        if value.is_null() {
            return kInvalidArgument;
        }
        match self.get(id) {
            Some(AttributeValue::Int(stored)) => {
                // SAFETY: `value` was null-checked above and is the plugin's
                // writable `i64` out-parameter for this call.
                unsafe { *value = stored };
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setFloat(&self, id: AttrID, value: f64) -> tresult {
        self.set(id, AttributeValue::Float(value))
    }

    unsafe fn getFloat(&self, id: AttrID, value: *mut f64) -> tresult {
        if value.is_null() {
            return kInvalidArgument;
        }
        match self.get(id) {
            Some(AttributeValue::Float(stored)) => {
                // SAFETY: `value` was null-checked above and is the plugin's
                // writable `f64` out-parameter for this call.
                unsafe { *value = stored };
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setString(&self, id: AttrID, string: *const u16) -> tresult {
        if string.is_null() {
            return kInvalidArgument;
        }
        let mut units = Vec::new();
        let mut cursor = string;
        // SAFETY: `string` was null-checked above and the SDK contract makes it
        // a NUL-terminated UTF-16 string, so every read up to and including the
        // terminator is in bounds; `cursor` never advances past the terminator.
        while unsafe { *cursor } != 0 {
            // SAFETY: the loop condition just read this unit and found it not
            // the terminator, so it is in bounds.
            units.push(unsafe { *cursor });
            // SAFETY: the unit at `cursor` is not the terminator, so one past it
            // is still inside the string (at most the terminator).
            cursor = unsafe { cursor.add(1) };
        }
        self.set(id, AttributeValue::String(units))
    }

    unsafe fn getString(&self, id: AttrID, string: *mut u16, size_in_bytes: uint32) -> tresult {
        if string.is_null() || size_in_bytes < 2 {
            return kInvalidArgument;
        }
        let Some(AttributeValue::String(stored)) = self.get(id) else {
            return kResultFalse;
        };
        let capacity = (size_in_bytes as usize / 2).saturating_sub(1);
        let length = stored.len().min(capacity);
        // SAFETY: `string` was null-checked and the plugin owns `size_in_bytes`
        // of room; `length <= capacity` leaves room for `length` units plus the
        // terminator. `stored` is host-owned, so the ranges cannot overlap.
        unsafe { std::ptr::copy_nonoverlapping(stored.as_ptr(), string, length) };
        // SAFETY: `length <= size_in_bytes / 2 - 1`, so index `length` is inside
        // the plugin's buffer.
        let terminator = unsafe { string.add(length) };
        // SAFETY: `terminator` is the in-bounds slot computed above.
        unsafe { *terminator = 0 };
        kResultOk
    }

    unsafe fn setBinary(&self, id: AttrID, data: *const c_void, size_in_bytes: uint32) -> tresult {
        if data.is_null() {
            return kInvalidArgument;
        }
        // SAFETY: `data` was null-checked above and the IAttributeList contract
        // has the plugin pass `size_in_bytes` readable bytes; the slice is copied
        // by `set` before this call returns.
        let bytes =
            unsafe { std::slice::from_raw_parts(data as *const u8, size_in_bytes as usize) };
        self.set(id, AttributeValue::Binary(bytes.into()))
    }

    unsafe fn getBinary(
        &self,
        id: AttrID,
        data: *mut *const c_void,
        size_in_bytes: *mut uint32,
    ) -> tresult {
        if data.is_null() || size_in_bytes.is_null() {
            return kInvalidArgument;
        }
        let Some(key) = attribute_key(id) else {
            return kInvalidArgument;
        };
        let Ok(entries) = self.entries.lock() else {
            return kInvalidArgument;
        };
        // The pointer is borrowed from the stored attribute, as the SDK's own
        // list lends it: valid until that attribute is replaced or the list is
        // released.
        let Some(AttributeValue::Binary(stored)) = entries.get(&key) else {
            return kResultFalse;
        };
        // SAFETY: `data` was null-checked above and is the plugin's writable
        // out-parameter for this call.
        unsafe { *data = stored.as_ptr() as *const c_void };
        // SAFETY: `size_in_bytes` was null-checked above and is the plugin's
        // writable out-parameter for this call.
        unsafe { *size_in_bytes = stored.len() as uint32 };
        kResultOk
    }
}

/// The host's `IMessage`, the envelope a component sends its controller.
pub struct Vst3Message {
    id: Mutex<Option<CString>>,
    /// `getAttributes` returns a *borrowed* pointer by the format's rule, so the
    /// list is owned here for the message's whole life and handed out without a
    /// reference-count change.
    attributes: ComWrapper<Vst3AttributeList>,
}

impl Default for Vst3Message {
    fn default() -> Self {
        Self {
            id: Mutex::new(None),
            attributes: ComWrapper::new(Vst3AttributeList::default()),
        }
    }
}

impl Class for Vst3Message {
    type Interfaces = (IMessage,);
}

impl IMessageTrait for Vst3Message {
    unsafe fn getMessageID(&self) -> FIDString {
        let Ok(id) = self.id.lock() else {
            return std::ptr::null();
        };
        match id.as_ref() {
            Some(id) => id.as_ptr(),
            None => std::ptr::null(),
        }
    }

    unsafe fn setMessageID(&self, id: FIDString) {
        let Ok(mut stored) = self.id.lock() else {
            return;
        };
        *stored = if id.is_null() {
            None
        } else {
            // SAFETY: `id` is non-null on this branch; the IMessage contract has
            // the plugin pass a NUL-terminated string that outlives this call.
            Some(unsafe { CStr::from_ptr(id) }.to_owned())
        };
    }

    unsafe fn getAttributes(&self) -> *mut IAttributeList {
        self.attributes
            .as_com_ref::<IAttributeList>()
            .map(|list| list.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    }
}
