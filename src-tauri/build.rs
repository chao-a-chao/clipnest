/// 仅为 macOS 目标编译只读传感器与受限 XPC 客户端，硬件写入代码只编入独立助手。
fn thermal_client() {
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() {
        Ok("aarch64") => "arm64",
        Ok("x86_64") => "x86_64",
        _ => panic!("不支持的 Mac 架构"),
    };
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    // 与包内温控助手使用同一份源码修订号；助手源码变化会重新编译客户端并触发助手重新授权同步。
    let revision = std::process::Command::new("sh")
        .arg("../macos/scripts/helper-revision.sh")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .map(|revision| revision.trim().to_owned())
        .filter(|revision| !revision.is_empty() && revision.len() <= 32 && revision.chars().all(|c| c.is_ascii_hexdigit()))
        .expect("无法计算温控助手源码修订号");
    for name in [
        "Thermal.h", "Thermal.m", "FanPolicy.h", "FanPolicy.m", "ThermalService.m",
        "ThermalAuthorization.h", "ThermalAuthorization.m", "Ocr.h", "ThermalClient.m",
    ] {
        println!("cargo:rerun-if-changed=../macos/Sources/{name}");
    }
    println!("cargo:rerun-if-changed=../macos/scripts/helper-revision.sh");
    for name in ["Thermal", "ThermalClient", "ThermalAuthorization", "Ocr"] {
        let source = format!("../macos/Sources/{name}.m");
        let object = out.join(format!("{name}.o"));
        let status = std::process::Command::new("xcrun")
            .args([
                "clang",
                "-arch",
                arch,
                "-mmacosx-version-min=13.0",
                "-fobjc-arc",
                "-Os",
                "-c",
                &source,
                "-o",
            ])
            .arg(&object)
            .arg(format!("-DCN_HELPER_REVISION=\"{revision}\""))
            .status()
            .expect("需要 Xcode 命令行工具");
        assert!(status.success(), "温控客户端编译失败");
        println!("cargo:rustc-link-arg={}", object.display());
    }
    for framework in ["IOKit", "Security", "Foundation", "ServiceManagement", "Vision"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}

/// 生成桌面端资源、命令权限和应用配置，构建时读取项目版本文件。
fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        thermal_client();
    }
    println!("cargo:rerun-if-changed=../version.json");
    // 跨平台构建时构建脚本在宿主机执行，数据目录必须按目标系统选择。
    let file = if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=installer-hooks.nsh");
        "tauri.windows.conf.json"
    } else {
        "tauri.conf.json"
    };
    println!("cargo:rerun-if-changed={file}");
    let config: serde_json::Value =
        serde_json::from_slice(&std::fs::read(file).expect("找不到应用配置"))
            .expect("应用配置无效");
    println!(
        "cargo:rustc-env=CLIPNEST_IDENTIFIER={}",
        config["identifier"].as_str().expect("缺少应用标识")
    );
    tauri_build::build();
}
