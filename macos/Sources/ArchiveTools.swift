// ClipNest 本机工具实现：压缩包解压 / 压缩 / 文件哈希。
// 仅依赖 macOS 自带的 /usr/bin/tar（bsdtar + libarchive，支持 zip、rar、rar5、7z、tar、gz、bz2、xz、cab、iso 等）
// 与 /usr/bin/ditto，以及系统 CryptoKit；不联网、不调用第三方二进制。

import Foundation
import CryptoKit

struct ToolError: Error {
    let message: String
}

struct ExtractResult {
    let dest: String
    let files: Int
}

struct ZipResult {
    let path: String
    let size: Int64
}

struct FileHashes {
    let name: String
    let size: Int64
    let md5: String
    let sha1: String
    let sha256: String
    let sha512: String
}

enum ArchiveTools {
    static let supportedExtensions: [String] = [
        "zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "tbz", "tbz2", "xz", "txz", "lzma", "z",
        "cab", "iso", "xar", "cpio", "jar", "apk", "epub", "docx", "xlsx", "pptx"
    ]

    // MARK: - 进程执行

    private struct RunResult {
        let status: Int32
        let stdout: String
        let stderr: String
        let timedOut: Bool
    }

    private static func run(_ path: String, _ args: [String], timeout: TimeInterval) -> RunResult {
        let fm = FileManager.default
        let token = UUID().uuidString
        let outURL = fm.temporaryDirectory.appendingPathComponent("clipnest-out-\(token)")
        let errURL = fm.temporaryDirectory.appendingPathComponent("clipnest-err-\(token)")
        fm.createFile(atPath: outURL.path, contents: nil)
        fm.createFile(atPath: errURL.path, contents: nil)
        defer {
            try? fm.removeItem(at: outURL)
            try? fm.removeItem(at: errURL)
        }
        guard let outHandle = try? FileHandle(forWritingTo: outURL),
              let errHandle = try? FileHandle(forWritingTo: errURL) else {
            return RunResult(status: -1, stdout: "", stderr: "无法创建临时文件", timedOut: false)
        }

        let process = Process()
        process.executableURL = URL(fileURLWithPath: path)
        process.arguments = args
        process.standardInput = FileHandle.nullDevice
        process.standardOutput = outHandle
        process.standardError = errHandle
        var env = ProcessInfo.processInfo.environment
        env["LANG"] = "en_US.UTF-8"
        env["LC_ALL"] = "en_US.UTF-8"
        env["COPYFILE_DISABLE"] = "1"
        process.environment = env

        do {
            try process.run()
        } catch {
            try? outHandle.close()
            try? errHandle.close()
            return RunResult(status: -1, stdout: "", stderr: error.localizedDescription, timedOut: false)
        }

        let semaphore = DispatchSemaphore(value: 0)
        process.terminationHandler = { _ in semaphore.signal() }
        var timedOut = false
        if semaphore.wait(timeout: .now() + timeout) == .timedOut {
            timedOut = true
            process.terminate()
            _ = semaphore.wait(timeout: .now() + 5)
        }
        try? outHandle.close()
        try? errHandle.close()

        let stdout = (try? String(contentsOf: outURL, encoding: .utf8)) ?? ""
        let stderr = (try? String(contentsOf: errURL, encoding: .utf8)) ?? ""
        return RunResult(status: process.terminationStatus, stdout: stdout, stderr: stderr, timedOut: timedOut)
    }

    private static func friendlyError(_ raw: String) -> String {
        let text = raw.lowercased()
        if text.contains("unrecognized archive format") || text.contains("not a valid") {
            return "无法识别的压缩格式，或文件已损坏"
        }
        if text.contains("passphrase") || text.contains("encrypted") || text.contains("password") {
            return "压缩包已加密，暂不支持带密码的压缩包"
        }
        if text.contains("truncated") || text.contains("unexpected end") || text.contains("damaged") {
            return "压缩包不完整或已损坏"
        }
        if text.contains("no such file") || text.contains("couldn't open") || text.contains("can't open") {
            return "找不到压缩包文件，可能已被移动或删除"
        }
        let firstLine = raw.split(separator: "\n").map(String.init).first ?? "操作失败"
        return firstLine.replacingOccurrences(of: "tar: ", with: "").replacingOccurrences(of: "ditto: ", with: "")
    }

    // MARK: - 默认解压目录

    static func defaultDestination(for archivePath: String) -> String {
        let fm = FileManager.default
        let url = URL(fileURLWithPath: archivePath)
        let parent = url.deletingLastPathComponent().path
        var base = url.lastPathComponent
        let lower = base.lowercased()
        let compound = [".tar.gz", ".tar.bz2", ".tar.xz", ".tar.lzma", ".tar.zst"]
        if let hit = compound.first(where: { lower.hasSuffix($0) }) {
            base = String(base.dropLast(hit.count))
        } else if let dot = base.lastIndex(of: "."), dot != base.startIndex {
            base = String(base[..<dot])
        }
        if base.isEmpty { base = "解压结果" }
        var dest = (parent as NSString).appendingPathComponent(base)
        var index = 2
        while fm.fileExists(atPath: dest) && index < 1000 {
            dest = (parent as NSString).appendingPathComponent("\(base) \(index)")
            index += 1
        }
        return dest
    }

    // MARK: - 列出压缩包内容

    static func listEntries(archive: String) -> Result<[String], ToolError> {
        guard FileManager.default.fileExists(atPath: archive) else {
            return .failure(ToolError(message: "找不到压缩包文件，可能已被移动或删除"))
        }
        let result = run("/usr/bin/tar", ["-tf", archive], timeout: 60)
        if result.timedOut { return .failure(ToolError(message: "读取压缩包超时")) }
        if result.status != 0 { return .failure(ToolError(message: friendlyError(result.stderr))) }
        let entries = result.stdout
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map(String.init)
        return .success(entries)
    }

    // MARK: - 解压

    static func extract(archive: String, to dest: String) -> Result<ExtractResult, ToolError> {
        let fm = FileManager.default
        guard fm.fileExists(atPath: archive) else {
            return .failure(ToolError(message: "找不到压缩包文件，可能已被移动或删除"))
        }
        var isDir: ObjCBool = false
        if fm.fileExists(atPath: dest, isDirectory: &isDir) {
            if !isDir.boolValue { return .failure(ToolError(message: "目标位置不是文件夹，请重新选择")) }
        } else {
            do {
                try fm.createDirectory(atPath: dest, withIntermediateDirectories: true)
            } catch {
                return .failure(ToolError(message: "无法创建目标文件夹：\(error.localizedDescription)"))
            }
        }

        let result = run("/usr/bin/tar", ["-xf", archive, "-C", dest], timeout: 1800)
        if result.timedOut { return .failure(ToolError(message: "解压超时，已中止")) }
        if result.status != 0 {
            // bsdtar 对部分损坏条目会返回非零但仍解出其余内容；仅当目标目录为空时视为失败
            let existing = (try? fm.contentsOfDirectory(atPath: dest)) ?? []
            if existing.isEmpty {
                return .failure(ToolError(message: friendlyError(result.stderr)))
            }
        }
        return .success(ExtractResult(dest: dest, files: countFiles(in: dest)))
    }

    private static func countFiles(in dir: String) -> Int {
        let fm = FileManager.default
        var count = 0
        if let enumerator = fm.enumerator(atPath: dir) {
            for case let item as String in enumerator {
                let full = (dir as NSString).appendingPathComponent(item)
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: full, isDirectory: &isDir), !isDir.boolValue { count += 1 }
            }
        }
        return count
    }

    // MARK: - 压缩为 ZIP

    static func zipFolder(_ folder: String) -> Result<ZipResult, ToolError> {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: folder, isDirectory: &isDir), isDir.boolValue else {
            return .failure(ToolError(message: "请选择一个文件夹"))
        }
        let url = URL(fileURLWithPath: folder)
        let name = url.lastPathComponent
        let parent = url.deletingLastPathComponent()
        var dest = parent.appendingPathComponent(name + ".zip").path
        var index = 2
        while fm.fileExists(atPath: dest) && index < 1000 {
            dest = parent.appendingPathComponent("\(name) \(index).zip").path
            index += 1
        }
        let result = run("/usr/bin/ditto", ["-c", "-k", "--keepParent", "--norsrc", "--noextattr", "--noacl", folder, dest], timeout: 1800)
        if result.timedOut {
            try? fm.removeItem(atPath: dest)
            return .failure(ToolError(message: "压缩超时，已中止"))
        }
        if result.status != 0 {
            try? fm.removeItem(atPath: dest)
            return .failure(ToolError(message: friendlyError(result.stderr)))
        }
        let size = ((try? fm.attributesOfItem(atPath: dest))?[.size] as? NSNumber)?.int64Value ?? 0
        return .success(ZipResult(path: dest, size: size))
    }

    // MARK: - 文件哈希

    private static func hex<D: Sequence>(_ digest: D) -> String where D.Element == UInt8 {
        digest.map { String(format: "%02x", $0) }.joined()
    }

    static func hashes(file: String) -> Result<FileHashes, ToolError> {
        let fm = FileManager.default
        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: file, isDirectory: &isDir) else {
            return .failure(ToolError(message: "找不到文件，可能已被移动或删除"))
        }
        if isDir.boolValue { return .failure(ToolError(message: "请选择文件而不是文件夹")) }
        guard let handle = FileHandle(forReadingAtPath: file) else {
            return .failure(ToolError(message: "无法读取该文件（可能没有权限）"))
        }
        defer { try? handle.close() }

        var md5 = Insecure.MD5()
        var sha1 = Insecure.SHA1()
        var sha256 = SHA256()
        var sha512 = SHA512()
        var total: Int64 = 0
        while true {
            let chunk: Data?
            do {
                chunk = try handle.read(upToCount: 1024 * 1024)
            } catch {
                return .failure(ToolError(message: "读取文件失败：\(error.localizedDescription)"))
            }
            guard let data = chunk, !data.isEmpty else { break }
            total += Int64(data.count)
            md5.update(data: data)
            sha1.update(data: data)
            sha256.update(data: data)
            sha512.update(data: data)
        }
        return .success(FileHashes(
            name: URL(fileURLWithPath: file).lastPathComponent,
            size: total,
            md5: hex(md5.finalize()),
            sha1: hex(sha1.finalize()),
            sha256: hex(sha256.finalize()),
            sha512: hex(sha512.finalize())
        ))
    }
}
