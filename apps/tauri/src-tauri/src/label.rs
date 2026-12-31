//! The line at the top of a window that shows a server, and the label that
//! hangs from it. It is a part of the window and not of the page, so the page
//! cannot read it. The one of a workspace on this device looks the same, and is
//! in `device-workspace-mark.tsx`.
use std::ffi::c_void;

use windows::Win32::Foundation::{COLORREF, HWND, POINT, RECT, SIZE};
use windows::Win32::Graphics::Gdi::*;
use windows::Win32::UI::WindowsAndMessaging::*;
use windows::core::w;

use crate::settings::Color;

const HEIGHT: f32 = 14.0;
const LINE: f32 = 3.0;
const ROUND: f32 = 6.0;
const BESIDE: f32 = 10.0;

pub struct Label(HWND);

impl Label {
    /// Clicks go through it to the page, which belongs to another process. That
    /// takes a layered window, and those can only be in another one when the
    /// manifest names Windows 8 or later.
    pub fn new(parent: HWND) -> windows::core::Result<Self> {
        let window = unsafe {
            CreateWindowExW(
                WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOPARENTNOTIFY,
                w!("STATIC"),
                w!("Server"),
                WS_CHILD | WS_CLIPSIBLINGS,
                0,
                0,
                1,
                1,
                Some(parent),
                None,
                None,
                None,
            )?
        };
        Ok(Self(window))
    }

    pub fn hide(&self) {
        let _ = unsafe { ShowWindow(self.0, SW_HIDE) };
    }

    /// Above everything else in the window.
    pub fn show(&self, width: i32, scale: f32, color: Color, ink: Color) {
        let height = (HEIGHT * scale).round() as i32;
        if width < 1 {
            return;
        }
        let drawn = unsafe { self.draw(width, height, scale, color, ink) };
        if let Err(error) = drawn {
            eprintln!("The label could not be drawn: {error}");
        }
        unsafe {
            let flags = SWP_NOACTIVATE | SWP_SHOWWINDOW;
            let _ = SetWindowPos(self.0, Some(HWND_TOP), 0, 0, width, height, flags);
        }
    }

    unsafe fn draw(
        &self,
        width: i32,
        height: i32,
        scale: f32,
        color: Color,
        ink: Color,
    ) -> windows::core::Result<()> {
        unsafe {
            let screen = GetDC(None);
            let canvas = CreateCompatibleDC(Some(screen));
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    // From the top to the bottom.
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut c_void = std::ptr::null_mut();
            let made = CreateDIBSection(Some(screen), &info, DIB_RGB_COLORS, &mut bits, None, 0);
            let result = made.and_then(|picture| {
                let before = SelectObject(canvas, picture.into());
                let tab = write(canvas, width, scale);
                let _ = GdiFlush();
                let pixels = std::slice::from_raw_parts_mut(
                    bits.cast::<[u8; 4]>(),
                    (width * height) as usize,
                );
                fill(pixels, width, scale, tab, color, ink);
                let size = SIZE {
                    cx: width,
                    cy: height,
                };
                let blend = BLENDFUNCTION {
                    BlendOp: AC_SRC_OVER as u8,
                    SourceConstantAlpha: 255,
                    AlphaFormat: AC_SRC_ALPHA as u8,
                    ..Default::default()
                };
                let updated = UpdateLayeredWindow(
                    self.0,
                    Some(screen),
                    None,
                    Some(&size),
                    Some(canvas),
                    Some(&POINT::default()),
                    COLORREF(0),
                    Some(&blend),
                    ULW_ALPHA,
                );
                SelectObject(canvas, before);
                let _ = DeleteObject(picture.into());
                updated
            });
            let _ = DeleteDC(canvas);
            ReleaseDC(None, screen);
            result
        }
    }
}

/// Writes the word in white on black, and says how wide the label is.
unsafe fn write(canvas: HDC, width: i32, scale: f32) -> f32 {
    unsafe {
        let font = CreateFontW(
            -(10.0 * scale).round() as i32,
            0,
            0,
            0,
            FW_SEMIBOLD.0 as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            // The colored edges of the other kind would need to know what is
            // below.
            ANTIALIASED_QUALITY,
            0,
            w!("Segoe UI"),
        );
        let before = SelectObject(canvas, font.into());
        SetTextColor(canvas, COLORREF(0x00ff_ffff));
        SetBkMode(canvas, TRANSPARENT);
        let mut word: Vec<u16> = "Server".encode_utf16().collect();
        let mut needed = RECT::default();
        DrawTextW(canvas, &mut word, &mut needed, DT_CALCRECT | DT_SINGLELINE);
        let mut place = RECT {
            left: 0,
            top: 0,
            right: width,
            bottom: (13.0 * scale).round() as i32,
        };
        let how = DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOCLIP;
        DrawTextW(canvas, &mut word, &mut place, how);
        SelectObject(canvas, before);
        let _ = DeleteObject(font.into());
        needed.right as f32 + 2.0 * BESIDE * scale
    }
}

/// How much of a pixel the line and the label cover, from 0 to 1.
fn covered(x: f32, y: f32, width: f32, scale: f32, tab: f32) -> f32 {
    if y < (LINE * scale).round() {
        return 1.0;
    }
    let (round, height) = (ROUND * scale, HEIGHT * scale);
    // Measured from the middle of the label to its round corners.
    let beside = (x - width / 2.0).abs() - (tab / 2.0 - round);
    let below = y - (height - round);
    let outside = beside.max(0.0).hypot(below.max(0.0));
    (round + 0.5 - outside).clamp(0.0, 1.0)
}

/// Turns the word on black into the label, with colors as Windows wants them.
fn fill(pixels: &mut [[u8; 4]], width: i32, scale: f32, tab: f32, color: Color, ink: Color) {
    for (at, pixel) in pixels.iter_mut().enumerate() {
        let (x, y) = (at as i32 % width, at as i32 / width);
        let shape = covered(x as f32 + 0.5, y as f32 + 0.5, width as f32, scale, tab);
        let word = f32::from(pixel[0]) / 255.0;
        let mix = |part: usize| {
            let (below, above) = (f32::from(color[part]), f32::from(ink[part]));
            ((below + (above - below) * word) * shape).round() as u8
        };
        *pixel = [mix(2), mix(1), mix(0), (shape * 255.0).round() as u8];
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn covers_the_line_and_the_label_only() {
        let at = |x: f32, y: f32| covered(x, y, 1200.0, 1.0, 50.0);
        assert_eq!([at(0.5, 0.5), at(1199.5, 2.5)], [1.0, 1.0]);
        assert_eq!([at(600.0, 13.5), at(600.0, 8.0)], [1.0, 1.0]);
        assert_eq!([at(300.0, 5.0), at(570.0, 5.0)], [0.0, 0.0]);
        // The corners are round, and the sides are straight.
        assert!(at(575.5, 13.5) < 0.1);
        assert_eq!(at(575.5, 4.5), 1.0);
    }
}
