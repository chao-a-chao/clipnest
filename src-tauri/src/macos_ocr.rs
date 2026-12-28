// macOS 离线 OCR：调用系统 Vision 框架识别剪贴板图片文字，无需额外模型或联网。
use std::{
    ffi::{c_char, CStr},
    ptr,
};

pub const MAX_OCR_BYTES: usize = 32 * 1024 * 1024;

extern "C" {
    fn cn_ocr_image(
        bytes: *const u8,
        len: usize,
        out_text: *mut *mut c_char,
        out_error: *mut *mut c_char,
    ) -> i32;
    fn cn_ocr_free(ptr: *mut c_char);
}

struct CStringGuard(*mut c_char);

impl Drop for CStringGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { cn_ocr_free(self.0) };
        }
    }
}

fn validate_input(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("图片数据为空，无法识别文字".into());
    }
    if bytes.len() > MAX_OCR_BYTES {
        return Err("图片超过 32 MB，暂不支持识别文字".into());
    }
    Ok(())
}

/// 识别图片字节中的文字，成功返回按行拼接的文本（可能为空字符串）。
pub fn recognize(bytes: &[u8]) -> Result<String, String> {
    validate_input(bytes)?;
    let mut out_text: *mut c_char = ptr::null_mut();
    let mut out_error: *mut c_char = ptr::null_mut();
    let code = unsafe { cn_ocr_image(bytes.as_ptr(), bytes.len(), &mut out_text, &mut out_error) };
    let text_guard = CStringGuard(out_text);
    let err_guard = CStringGuard(out_error);
    if code != 0 {
        let message = if err_guard.0.is_null() {
            "识别文字失败".to_string()
        } else {
            unsafe { CStr::from_ptr(err_guard.0) }
                .to_string_lossy()
                .into_owned()
        };
        return Err(message);
    }
    if text_guard.0.is_null() {
        return Ok(String::new());
    }
    Ok(unsafe { CStr::from_ptr(text_guard.0) }
        .to_string_lossy()
        .into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_empty_and_oversized_images() {
        assert!(validate_input(&[]).is_err());
        let oversized = vec![0u8; MAX_OCR_BYTES + 1];
        assert!(validate_input(&oversized).is_err());
        assert!(validate_input(&[1, 2, 3]).is_ok());
    }
}