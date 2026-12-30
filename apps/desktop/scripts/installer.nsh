; 新安装只允许专用空目录，覆盖安装须与登记的程序一致。
!include FileFunc.nsh

!macro MultivacCheckRoot name fallback
  System::Call 'kernel32::GetEnvironmentVariableW(w "${name}", w .r2, i ${NSIS_MAX_STRLEN}) i.r1'
  IntCmp $1 ${NSIS_MAX_STRLEN} reject 0 reject
  StrCmp $1 0 0 +2
  StrCpy $2 "${fallback}"
  System::Call 'shlwapi::StrTrimW(w r2 r2, w " $\t$\r$\n") i'
  StrCmp $2 "" 0 +2
  StrCpy $2 "${fallback}"
  Call MultivacNormalize
  IfErrors reject
  StrLen $1 $0
  StrCpy $3 $2 $1
  StrCmp $3 $0 reject
  StrLen $1 $2
  StrCpy $3 $0 $1
  StrCmp $3 $2 reject
!macroend

; 模板在解包前运行已登记的旧卸载器，目标目录改变也不例外。
; 未实现按清单删除的旧版不能直接自动卸载。
!macro MultivacCheckUpgrade hive key
  ReadRegStr $0 ${hive} "${key}" UninstallString
  ${If} $0 != ""
    ReadRegStr $1 ${hive} "${key}" MultivacSafeUninstaller
    ReadRegStr $2 ${hive} "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${StdUtils.HashFile} $3 "SHA2-256" "$2\${UNINSTALL_FILENAME}"
    StrLen $4 $3
    ${If} $4 != 64
    ${OrIf} $1 != "$3:$0"
      MessageBox MB_ICONSTOP|MB_OK "Back up your files and remove the legacy Multivac installation before upgrading." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend
!ifndef BUILD_UNINSTALLER
  Var multivacDirectoryGuide
  !define MUI_DIRECTORYPAGE_TEXT_TOP "$multivacDirectoryGuide"
!endif

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    ; $2 为输入和结果。先折叠点段，再沿已有祖先展开短名。拒绝重解析点，
    ; 不把目录联接或悬空链接误判为普通目录。末尾的分隔符限定比较边界。
    Function MultivacNormalize
      StrCpy $3 $2 1 1
      StrCmp $3 ":" 0 invalid
      StrCpy $3 $2 1 2
      StrCmp $3 "\" absolute
      StrCmp $3 "/" 0 invalid
    absolute:
      System::Call 'kernel32::GetFullPathNameW(w r2, i ${NSIS_MAX_STRLEN}, w .r3, p 0) i.r4'
      IntCmp $4 0 invalid invalid
      IntCmp $4 259 invalid 0 invalid
      StrCpy $4 $3 1 -1
      StrCmp $4 "\" 0 +2
      StrCpy $3 $3 -1
      StrCpy $5 ""
    ancestor:
      StrLen $4 $3
      IntCmp $4 2 0 invalid +2
      StrCpy $3 "$3\"
      System::Call 'kernel32::GetFileAttributesW(w r3) i.r4 ?e'
      Pop $6
      StrCmp $4 -1 0 found
      StrCmp $6 2 missing
      StrCmp $6 3 0 invalid
    missing:
      StrLen $4 $3
      IntCmp $4 3 invalid invalid
      ${GetFileName} "$3" $4
      StrCpy $5 "\$4$5"
      ${GetParent} "$3" $3
      Goto ancestor
    found:
      ClearErrors
      GetFullPathName $2 "$3"
      IfErrors invalid
      StrCpy $4 $2 1 -1
      StrCmp $4 "\" 0 +2
      StrCpy $2 $2 -1
      StrCpy $2 "$2$5\"
    checkAncestor:
      StrLen $4 $3
      IntCmp $4 3 valid valid
      System::Call 'kernel32::GetFileAttributesW(w r3) i.r4'
      IntOp $4 $4 & 0x410
      IntCmp $4 16 0 invalid invalid
      ${GetParent} "$3" $3
      Goto checkAncestor
    valid:
      ClearErrors
      Return
    invalid:
      SetErrors
    FunctionEnd

    Function MultivacCheckDirectory
      Push $0
      Push $1
      Push $2
      Push $3
      Push $4
      Push $5
      Push $6
      StrCpy $2 $INSTDIR
      Call MultivacNormalize
      IfErrors reject
      StrCpy $0 $2
      !insertmacro MultivacCheckRoot MULTIVAC_WORK_ROOT "$PROFILE\Multivac"
      !insertmacro MultivacCheckRoot MULTIVAC_DATA_DIR "$PROFILE\.multivac"
      System::Call 'kernel32::GetFileAttributesW(w "$INSTDIR") i.r0 ?e'
      Pop $1
      StrCmp $0 -1 0 existing
      ; 只有文件或父目录尚未创建，才能当作新目录。
      StrCmp $1 2 accept
      StrCmp $1 3 accept reject
    existing:
      IntOp $0 $0 & 0x410
      IntCmp $0 16 +1 reject reject
      ReadRegStr $0 SHELL_CONTEXT "${INSTALL_REGISTRY_KEY}" InstallLocation
      StrCmp $INSTDIR $0 0 checkEmpty
      IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 checkEmpty
      IfFileExists "$INSTDIR\${UNINSTALL_FILENAME}" accept
    checkEmpty:
      ClearErrors
      FindFirst $0 $1 "$INSTDIR\*"
      IfErrors reject
    nextEntry:
      StrCmp $1 "" empty
      StrCmp $1 "." skip
      StrCmp $1 ".." skip
      FindClose $0
      Goto reject
    skip:
      FindNext $0 $1
      Goto nextEntry
    empty:
      FindClose $0
    accept:
      ClearErrors
      Goto done
    reject:
      SetErrors
    done:
      Pop $6
      Pop $5
      Pop $4
      Pop $3
      Pop $2
      Pop $1
      Pop $0
    FunctionEnd

    ; 目录页显示的是用户输入，实际安装前向导可能补上 Multivac 子目录。
    Function .onVerifyInstDir
      Push $0
      Push $INSTDIR
      Call instFilesPre
      Call MultivacCheckDirectory
      Pop $INSTDIR
      Pop $0
      IfErrors 0 +2
      Abort
    FunctionEnd
  !endif
!macroend

; 静默安装不经过目录页，/D 参数是最终路径。
!macro customInit
  StrCpy $multivacDirectoryGuide "Choose a new or empty folder for Multivac, or use the existing installation folder. Keep data and work directories separate from the application folder."
  StrCmp $LANGUAGE 2052 0 +2
  StrCpy $multivacDirectoryGuide "点击“浏览”或输入安装路径。请选择新的文件夹、空文件夹或原安装目录。程序目录不得与数据目录或工作根互相包含。"
  !insertmacro MultivacCheckUpgrade HKCU "${UNINSTALL_REGISTRY_KEY}"
  !insertmacro MultivacCheckUpgrade HKLM "${UNINSTALL_REGISTRY_KEY}"
  !ifdef UNINSTALL_REGISTRY_KEY_2
    !insertmacro MultivacCheckUpgrade HKCU "${UNINSTALL_REGISTRY_KEY_2}"
    !insertmacro MultivacCheckUpgrade HKLM "${UNINSTALL_REGISTRY_KEY_2}"
  !endif
  ; --updated 也会跳过目录页，但交互模式仍会运行 instFilesPre。
  ${IfNot} ${Silent}
    ${IfNot} ${isUpdated}
      Goto done
    ${EndIf}
    Call instFilesPre
  ${EndIf}
  Call MultivacCheckDirectory
  IfErrors 0 done
  SetErrorLevel 2
  Quit
  done:
  ClearErrors
!macroend

!macro customInstall
  ReadRegStr $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
  ${StdUtils.HashFile} $1 "SHA2-256" "$INSTDIR\${UNINSTALL_FILENAME}"
  WriteRegStr SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" MultivacSafeUninstaller "$1:$0"
!macroend

; 从 x64 构建产物生成只读清单，嵌入卸载器，不信任安装目录中的清单文件。
; 每条记录是目录开始、目录结束或文件摘要，名字只含单个路径分量。
!macro customRemoveFiles
  InitPluginsDir
  File /oname=$PLUGINSDIR\multivac-files.txt "${MULTIVAC_MANIFEST}"
  SetOutPath $TEMP
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  StrCpy $2 $INSTDIR
  StrCpy $3 0
  System::Call 'kernel32::GetFileAttributesW(w r2) i.r4'
  IntOp $4 $4 & 0x410
  IntCmp $4 16 0 cleanupFailed cleanupFailed
  ClearErrors
  FileOpen $0 "$PLUGINSDIR\multivac-files.txt" r
  IfErrors cleanupFailed
  nextRecord:
    ClearErrors
    FileReadUTF16LE $0 $1
    IfErrors cleanupFailed
    StrCpy $1 $1 -2
    StrCmp $1 "!" endRecords
    StrCpy $4 $1 1
    StrCmp $4 "+" enterDirectory
    StrCmp $4 "-" leaveDirectory
    StrCmp $3 0 0 nextRecord
    StrCpy $4 $1 64
    StrCpy $5 $1 "" 64
    StrCpy $5 "$2\$5"
    System::Call 'kernel32::GetFileAttributesW(w r5) i.r6'
    IntOp $6 $6 & 0x410
    StrCmp $6 0 0 nextRecord
    ${StdUtils.HashFile} $6 "SHA2-256" "$5"
    StrCmp $6 $4 0 nextRecord
    Delete "$5"
    Goto nextRecord
  enterDirectory:
    StrCmp $3 0 0 skipDirectory
    StrCpy $4 $1 "" 1
    StrCpy $5 "$2\$4"
    StrLen $4 $5
    IntCmp $4 259 skipDirectory 0 skipDirectory
    System::Call 'kernel32::GetFileAttributesW(w r5) i.r6'
    IntOp $6 $6 & 0x410
    IntCmp $6 16 0 skipDirectory skipDirectory
    StrCpy $2 $5
    Goto nextRecord
  skipDirectory:
    ; 不穿过目录联接，跳过整个子树。
    IntOp $3 $3 + 1
    Goto nextRecord
  leaveDirectory:
    StrCmp $3 0 removeEmpty
    IntOp $3 $3 - 1
    Goto nextRecord
  removeEmpty:
    RMDir "$2"
    ${GetParent} "$2" $2
    Goto nextRecord
  endRecords:
    FileClose $0
    Delete "$INSTDIR\${UNINSTALL_FILENAME}"
    RMDir "$INSTDIR"
    ClearErrors
    Goto cleanupDone
  cleanupFailed:
    Abort "Unable to verify Multivac installation files."
  cleanupDone:
    Pop $6
    Pop $5
    Pop $4
    Pop $3
    Pop $2
    Pop $1
    Pop $0
!macroend
