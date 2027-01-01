use super::*;
use vst3::ComWrapper;
use vst3::Steinberg::{IPlugViewContentScaleSupport, IPlugViewContentScaleSupportTrait};

/// COM identity is defined on `FUnknown` alone. An object that implements
/// two interfaces hands out a different address for each, so comparing
/// interface pointers answers "different objects" about one object — which
/// is how a frame ends up refusing its own view's resize.
#[test]
fn one_object_has_one_identity_whatever_interface_it_is_asked_through() {
    struct TwoFacedObject;

    impl Class for TwoFacedObject {
        type Interfaces = (IPlugFrame, IPlugViewContentScaleSupport);
    }

    impl IPlugFrameTrait for TwoFacedObject {
        unsafe fn resizeView(&self, _view: *mut IPlugView, _size: *mut ViewRect) -> tresult {
            kResultOk
        }
    }

    impl IPlugViewContentScaleSupportTrait for TwoFacedObject {
        unsafe fn setContentScaleFactor(&self, _scale: f32) -> tresult {
            kResultOk
        }
    }

    let object = ComWrapper::new(TwoFacedObject);
    let frame = object
        .as_com_ref::<IPlugFrame>()
        .expect("the object implements IPlugFrame")
        .as_ptr();
    let scaling = object
        .as_com_ref::<IPlugViewContentScaleSupport>()
        .expect("the object implements IPlugViewContentScaleSupport")
        .as_ptr();

    assert!(
        !ptr::eq(frame.cast::<u8>(), scaling.cast::<u8>()),
        "the two interfaces must sit at different addresses, or this proves nothing"
    );
    // SAFETY: `frame` borrows the live object this test owns.
    let frame_identity = unsafe { com_identity(frame) };
    // SAFETY: `scaling` borrows the same live object this test owns.
    let scaling_identity = unsafe { com_identity(scaling) };
    assert!(frame_identity.is_some());
    assert_eq!(frame_identity, scaling_identity);
}
