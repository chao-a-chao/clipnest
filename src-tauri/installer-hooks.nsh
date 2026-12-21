; 升级时保留登录项。卸载时只清理与本次安装路径完全一致的启动命令。
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    Push $0
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipNest"
    ${If} $0 == '"$INSTDIR\${MAINBINARYNAME}.exe" --autostart'
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ClipNest"
    ${EndIf}
    Pop $0
  ${EndIf}
!macroend
