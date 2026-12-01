//! Cuts the transparent main window to the drawn casing. Windows hit-tests a transparent
//! WebView2 window by its rectangle, so without a window region a click into a transparent
//! corner would land in Hallosaurus instead of the desktop behind it.
use crate::device::{error, Failure, Result};
use serde::Deserialize;
use windows_sys::Win32::{
    Foundation::HWND,
    Graphics::Gdi::{CombineRgn, CreateRoundRectRgn, DeleteObject, SetWindowRgn, HRGN, RGN_ERROR, RGN_OR},
};

/// One rounded rectangle of the casing in physical pixels, relative to the window.
#[derive(Deserialize)]
pub struct Part {
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    radius: i32,
}

const MAX_PARTS: usize = 8;
const MAX_EXTENT: i32 = 1 << 15;

fn invalid() -> Failure {
    error("invalid_shape", "Die Gehäuseform ist ungültig.")
}

fn checked(parts: &[Part]) -> Result<()> {
    if parts.is_empty() || parts.len() > MAX_PARTS {
        return Err(invalid());
    }
    let fits = |start: i32, length: i32| start >= 0 && length > 0 && start + length <= MAX_EXTENT;
    for part in parts {
        let radius_fits = part.radius >= 0 && part.radius <= part.width.min(part.height);
        if !fits(part.x, part.width) || !fits(part.y, part.height) || !radius_fits {
            return Err(invalid());
        }
    }
    Ok(())
}

unsafe fn rounded(part: &Part) -> HRGN {
    // The region excludes its right and bottom edge, hence the extra pixel.
    CreateRoundRectRgn(
        part.x,
        part.y,
        part.x + part.width + 1,
        part.y + part.height + 1,
        2 * part.radius,
        2 * part.radius,
    )
}

unsafe fn region(parts: &[Part]) -> Option<HRGN> {
    let region = rounded(&parts[0]);
    if region.is_null() {
        return None;
    }
    for part in &parts[1..] {
        let next = rounded(part);
        let combined = !next.is_null() && CombineRgn(region, region, next, RGN_OR) != RGN_ERROR;
        if !next.is_null() {
            DeleteObject(next);
        }
        if !combined {
            DeleteObject(region);
            return None;
        }
    }
    Some(region)
}

/// Runs on the main thread (synchronous command), which owns the window.
#[tauri::command]
pub fn shape(window: tauri::WebviewWindow, parts: Vec<Part>) -> Result<()> {
    checked(&parts)?;
    let hwnd = window
        .hwnd()
        .map_err(|_| error("internal", "Das Fenster ist nicht erreichbar."))?
        .0 as HWND;
    unsafe {
        let region = region(&parts).ok_or_else(|| error("internal", "Die Gehäuseform ließ sich nicht anlegen."))?;
        // After a successful call the system owns the region.
        if SetWindowRgn(hwnd, region, 1) == 0 {
            DeleteObject(region);
            return Err(error("internal", "Die Gehäuseform ließ sich nicht setzen."));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn part(x: i32, y: i32, width: i32, height: i32, radius: i32) -> Part {
        Part { x, y, width, height, radius }
    }

    #[test]
    fn accepts_a_casing_with_side_keys() {
        assert!(checked(&[part(7, 0, 706, 1185, 69), part(0, 260, 12, 96, 3)]).is_ok());
    }

    #[test]
    fn rejects_empty_negative_oversized_and_too_many_parts() {
        assert!(checked(&[]).is_err());
        assert!(checked(&[part(-1, 0, 10, 10, 0)]).is_err());
        assert!(checked(&[part(0, 0, 0, 10, 0)]).is_err());
        assert!(checked(&[part(0, 0, 10, 10, 11)]).is_err());
        assert!(checked(&[part(MAX_EXTENT - 5, 0, 10, 10, 0)]).is_err());
        let many: Vec<_> = (0..=MAX_PARTS as i32).map(|i| part(i, 0, 10, 10, 0)).collect();
        assert!(checked(&many).is_err());
    }

    #[test]
    fn builds_a_union_region() {
        unsafe {
            let built = region(&[part(5, 0, 100, 200, 20), part(0, 50, 8, 40, 2)]).expect("region");
            DeleteObject(built);
        }
    }
}
