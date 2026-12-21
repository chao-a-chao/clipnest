/// 生成桌面端资源、命令权限和应用配置，构建时读取项目版本文件。
fn main() {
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
