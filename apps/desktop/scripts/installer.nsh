; NSIS 会在卸载时递归移除程序目录。新安装只允许专用空目录，覆盖安装须与登记的程序一致。
!ifndef BUILD_UNINSTALLER
  Var multivacDirectoryGuide
  !define MUI_DIRECTORYPAGE_TEXT_TOP "$multivacDirectoryGuide"
!endif

!macro customHeader
  !ifndef BUILD_UNINSTALLER
    Function MultivacCheckDirectory
      Push $0
      Push $1
      StrCmp $INSTDIR "$PROFILE\Multivac" reject
      StrCmp $INSTDIR "$PROFILE\.multivac" reject
      ReadEnvStr $0 "MULTIVAC_WORK_ROOT"
      StrCmp $INSTDIR $0 reject
      ReadEnvStr $0 "MULTIVAC_DATA_DIR"
      StrCmp $INSTDIR $0 reject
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
  StrCpy $multivacDirectoryGuide "Choose a new or empty folder for Multivac, or use the existing installation folder. Uninstalling removes the program folder and its contents. Keep your own files elsewhere."
  StrCmp $LANGUAGE 2052 0 +2
  StrCpy $multivacDirectoryGuide "点击“浏览”或输入安装路径。请选择新的文件夹、空文件夹或原安装目录。卸载会删除程序目录及其中的文件，请将个人文件保存在其他位置。"
  IfSilent 0 done
  Call MultivacCheckDirectory
  IfErrors 0 done
  SetErrorLevel 2
  Quit
  done:
!macroend
