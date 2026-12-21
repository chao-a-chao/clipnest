"""在临时目录验证真实安装命令的控制流，所有管理员及 launchd 操作由本地夹具替代。"""
import os
import pathlib
import shlex
import subprocess
import sys
import tempfile


def safe_script(source, library, launchctl, uid):
    """固定替换系统路径和命令，并禁止测试以 root 身份运行。"""
    assert os.geteuid() != 0
    return (source.replace("/Library/PrivilegedHelperTools", str(library / "PrivilegedHelperTools"))
            .replace("/Library/LaunchDaemons", str(library / "LaunchDaemons"))
            .replace("for path in /Library ", "for path in " + shlex.quote(str(library)) + " ")
            .replace('[ "$(id -u)" = 0 ]', '[ "$(id -u)" = ' + str(uid) + ' ]')
            .replace('[ "$(stat -f %u "$1")" = 0 ]', '[ "$(stat -f %u "$1")" = ' + str(uid) + ' ]')
            .replace("/bin/launchctl", shlex.quote(str(launchctl)))
            .replace("/usr/bin/install -o root -g wheel", "/usr/bin/install")
            .replace("/usr/sbin/chown root:wheel", "/usr/bin/true")
            .replace("/usr/bin/codesign", '"$CLIPNEST_TEST_SIGN"'))


def main(install, remove):
    """模拟安装、升级失败回滚、待恢复记录阻止卸载及最终移除。"""
    assert os.geteuid() != 0
    with tempfile.TemporaryDirectory(prefix="clipnest-thermal-authorization-") as temp:
        base = pathlib.Path(temp)
        library = base / "Library"
        root = library / "PrivilegedHelperTools"
        plist_dir = library / "LaunchDaemons"
        for folder in (library, root, plist_dir):
            folder.mkdir(mode=0o755)
        service = root / "app.clipnest.mac.thermal"
        plist = plist_dir / "app.clipnest.mac.thermal.plist"
        fake = base / "launchctl"
        fake.write_text("""#!/bin/bash
set -eu
case "$1" in
 print) test -f "$CLIPNEST_TEST_LOADED";;
 bootout) rm -f "$CLIPNEST_TEST_LOADED";;
 enable) :;;
 bootstrap)
   if [ -e "$CLIPNEST_TEST_FAIL" ]; then
     rm "$CLIPNEST_TEST_FAIL"
     exit 1
   fi
   test -f "$3"
   touch "$CLIPNEST_TEST_LOADED";;
 *) exit 99;;
esac
""")
        fake.chmod(0o700)
        uid = os.getuid()
        commands = [safe_script(p.read_text(), library, fake, uid) for p in [install, remove]]
        assert all("/bin/launchctl " not in cmd and "/Library/LaunchDaemons/" not in cmd.replace(str(library) + "/", "") for cmd in commands)
        env = dict(os.environ, CLIPNEST_TEST_LOADED=str(base / "loaded"),
                   CLIPNEST_TEST_FAIL=str(base / "fail"), CLIPNEST_TEST_SIGN="/usr/bin/true")

        def run(command, expected=True, sign="/usr/bin/true"):
            """只执行经过固定路径替换的夹具脚本，确认退出状态。"""
            result = subprocess.run(["/bin/bash", "-c", commands[command]],
                                    env=dict(env, CLIPNEST_TEST_SIGN=sign), text=True, capture_output=True)
            assert (result.returncode == 0) == expected, (result.returncode, result.stderr)

        run(0)
        assert service.is_dir() and plist.is_file() and (base / "loaded").exists()
        original = (service / "authorization.json").read_bytes()
        original_helper = (service / "ClipNestThermal").stat().st_ino
        run(0, expected=False, sign="/usr/bin/false")
        assert (service / "ClipNestThermal").stat().st_ino == original_helper and (base / "loaded").exists()
        (base / "fail").touch()
        run(0, expected=False)
        assert (service / "authorization.json").read_bytes() == original
        assert (service / "ClipNestThermal").stat().st_ino == original_helper and (base / "loaded").exists()
        journal = service / "ownership.json"
        journal.write_text("[1,0]")
        run(1, expected=False)
        run(0, expected=False)
        assert journal.exists() and (base / "loaded").exists()
        journal.unlink()
        run(0)
        run(1)
        assert not service.exists() and not plist.exists() and not (base / "loaded").exists()
        assert not list(root.iterdir())
    print("通过：隔离安装、签名验证失败、更新回滚、待恢复阻止更新和卸载、最终移除")


if __name__ == "__main__":
    main(*(pathlib.Path(arg) for arg in sys.argv[1:]))
