// Windows 离线 OCR：通过系统 Windows PowerShell 调用 WinRT Windows.Media.Ocr.OcrEngine，
// 零新增 crate 依赖，兼容 MSVC 与 macOS gnullvm 交叉编译。
use std::path::PathBuf;

pub const MAX_OCR_BYTES: usize = 32 * 1024 * 1024;

fn validate_input(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("图片数据为空，无法识别文字".into());
    }
    if bytes.len() > MAX_OCR_BYTES {
        return Err("图片超过 32 MB，暂不支持识别文字".into());
    }
    Ok(())
}

/// 根据图片格式推断临时文件后缀，供 WinRT BitmapDecoder 正确解码。
fn image_extension(bytes: &[u8]) -> &'static str {
    match image::guess_format(bytes).ok() {
        Some(image::ImageFormat::Png) => "png",
        Some(image::ImageFormat::Jpeg) => "jpg",
        Some(image::ImageFormat::Bmp) => "bmp",
        Some(image::ImageFormat::Tiff) => "tif",
        _ => "png",
    }
}

#[cfg(windows)]
fn system_powershell() -> Result<PathBuf, String> {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .ok_or_else(|| "无法定位 Windows 系统目录".to_string())?;
    Ok(root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
}

/// 识别图片字节中的文字，成功返回按行拼接的 UTF-8 文本（可能为空字符串）。
#[cfg(windows)]
pub fn recognize(bytes: &[u8]) -> Result<String, String> {
    use std::io::Write;
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    validate_input(bytes)?;
    let ext = image_extension(bytes);
    let mut temp = tempfile::Builder::new()
        .prefix("clipnest-ocr-")
        .suffix(&format!(".{ext}"))
        .tempfile()
        .map_err(|_| "无法创建 OCR 临时图片文件".to_string())?;
    temp.write_all(bytes)
        .map_err(|_| "无法写入 OCR 临时图片文件".to_string())?;
    temp.flush()
        .map_err(|_| "无法刷新 OCR 临时图片文件".to_string())?;

    // 仅运行固定脚本，图片路径经环境变量传入，避免中文路径与命令转义问题。
    const SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

function Await($op, $type) {
    $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
        $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
    })[0].MakeGenericMethod($type)
    $task = $asTask.Invoke($null, @($op))
    $task.Wait()
    return $task.Result
}

$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) {
    foreach ($tag in @('zh-Hans-CN', 'zh-Hans', 'zh-Hant', 'en-US')) {
        $lang = New-Object Windows.Globalization.Language($tag)
        if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($lang)) {
            $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($lang)
            if ($engine) { break }
        }
    }
}
if (-not $engine) {
    [Console]::Error.WriteLine('NO_OCR_LANGUAGE')
    exit 2
}

$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:CLIPNEST_OCR_IMAGE)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
try {
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
    if ($result.Lines) {
        $lines = $result.Lines | ForEach-Object { $_.Text }
        [Console]::Out.Write(($lines -join "`n"))
    }
} finally {
    $stream.Dispose()
}
"#;

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let output = Command::new(system_powershell()?)
        .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", SCRIPT])
        .env("CLIPNEST_OCR_IMAGE", temp.path())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|_| "无法启动 Windows OCR 组件".to_string())?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        if stderr.contains("NO_OCR_LANGUAGE") {
            return Err("当前系统未安装可用的 OCR 语言包，请在 Windows 设置 → 时间和语言中添加中文或英文语言功能".into());
        }
        return Err("Windows 图片文字识别失败".into());
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim_end().to_string())
}

#[cfg(not(windows))]
#[allow(dead_code)]
pub fn recognize(bytes: &[u8]) -> Result<String, String> {
    validate_input(bytes)?;
    Err("当前平台不使用 Windows OCR".into())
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

    #[test]
    fn detects_extension_from_bytes() {
        let png = include_bytes!("../../assets/icon-256.png");
        assert_eq!(image_extension(png), "png");
        assert_eq!(image_extension(&[0xff, 0xd8, 0xff, 0xe0]), "jpg");
        assert_eq!(image_extension(&[b'B', b'M', 0, 0]), "bmp");
    }
}