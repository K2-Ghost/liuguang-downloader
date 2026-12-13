Unicode true
!define PRODUCT_NAME "流光"
!define PRODUCT_NAME_EN "K2Ghost Downloader"
!define PRODUCT_VERSION "1.3.0"
!define PRODUCT_PUBLISHER "K2Ghost"
!define PRODUCT_EXE "流光.exe"
!define APP_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\LiuGuangDownloader"
!define REG_UNINST "Software\LiuGuangDownloader"

SetCompressor /SOLID lzma
SetCompressorDictSize 64

Name "${PRODUCT_NAME} ${PRODUCT_VERSION}"
OutFile "..\release\LiuGuang_Setup_1.3.0.exe"
InstallDir "$PROGRAMFILES64\${PRODUCT_NAME}"
InstallDirRegKey HKLM "${REG_UNINST}" "InstallDir"
RequestExecutionLevel admin
ShowInstDetails show
ShowUnInstDetails show
BrandingText "${PRODUCT_NAME} 安装程序"

VIProductVersion "1.3.0.0"
VIAddVersionKey /LANG=2052 "ProductName" "${PRODUCT_NAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "${PRODUCT_NAME} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=2052 "ProductVersion" "${PRODUCT_VERSION}"
VIAddVersionKey /LANG=2052 "CompanyName" "${PRODUCT_PUBLISHER}"
VIAddVersionKey /LANG=2052 "LegalCopyright" "Copyright © 2026 ${PRODUCT_PUBLISHER}"

!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define MUI_ABORTWARNING
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_BITMAP "header.bmp"
!define MUI_HEADERIMAGE_RIGHT
!define MUI_WELCOMEFINISHPAGE_BITMAP "wizard.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "wizard.bmp"

!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${PRODUCT_NAME} ${PRODUCT_VERSION}"
!define MUI_WELCOMEPAGE_TEXT "这是一个多线程下载工具，支持 HTTP/HTTPS 分段下载、断点续传、磁力链。$\r$\n$\r$\n点击「下一步」继续。安装过程中可以自选安装目录。"
!define MUI_DIRECTORYPAGE_TEXT_TOP "请选择 ${PRODUCT_NAME} 的安装位置。如果不想装在默认目录，点「浏览」换一个文件夹。$\r$\n$\r$\n需要磁盘空间约 280 MB。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${PRODUCT_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即运行 ${PRODUCT_NAME}"
!define MUI_FINISHPAGE_LINK "查看使用说明"
!define MUI_FINISHPAGE_LINK_LOCATION "$INSTDIR\使用说明.txt"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

; 安装包与卸载器自身的图标（否则显示 NSIS 默认图标）
Icon "icon.ico"
UninstallIcon "icon.ico"

/* ---------------- 安装 ---------------- */
Function .onInit
  ; 已有安装：读取上次目录
  ReadRegStr $0 HKLM "${REG_UNINST}" "InstallDir"
  ${If} $0 != ""
    StrCpy $INSTDIR $0
  ${EndIf}
FunctionEnd

Section "主程序" SecMain
  SectionIn RO

  ; 结束正在运行的实例
  nsExec::Exec 'taskkill /F /IM "${PRODUCT_EXE}" /T'
  Pop $0
  Sleep 1200

  ; 清理旧版本文件（保留用户数据，数据在 %APPDATA%）
  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\resources"

  SetOutPath "$INSTDIR"
  SetOverwrite on
  File /r "..\release\win-unpacked\*.*"
  File "..\使用说明.txt"

  ; 卸载程序
  WriteUninstaller "$INSTDIR\Uninstall.exe"

  ; 开始菜单
  CreateDirectory "$SMPROGRAMS\${PRODUCT_NAME}"
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}\使用说明.lnk" "$INSTDIR\使用说明.txt"
  CreateShortCut "$SMPROGRAMS\${PRODUCT_NAME}\卸载 ${PRODUCT_NAME}.lnk" "$INSTDIR\Uninstall.exe"

  ; 桌面快捷方式（所有用户）
  CreateShortCut "$DESKTOP\${PRODUCT_NAME}.lnk" "$INSTDIR\${PRODUCT_EXE}" "" "$INSTDIR\${PRODUCT_EXE}" 0

  ; 注册表
  WriteRegStr HKLM "${REG_UNINST}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "${REG_UNINST}" "Version" "${PRODUCT_VERSION}"

  WriteRegStr HKLM "${APP_KEY}" "DisplayName" "${PRODUCT_NAME}"
  WriteRegStr HKLM "${APP_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
  WriteRegStr HKLM "${APP_KEY}" "Publisher" "${PRODUCT_PUBLISHER}"
  WriteRegStr HKLM "${APP_KEY}" "DisplayIcon" "$INSTDIR\${PRODUCT_EXE}"
  WriteRegStr HKLM "${APP_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${APP_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKLM "${APP_KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKLM "${APP_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${APP_KEY}" "NoRepair" 1

  ; 估算体积
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  IntFmt $0 "0x%08X" $0
  WriteRegDWORD HKLM "${APP_KEY}" "EstimatedSize" "$0"

  ; 写入卸载信息
  WriteRegStr HKLM "${APP_KEY}" "DisplayVersion" "${PRODUCT_VERSION}"
SectionEnd

/* ---------------- 卸载 ---------------- */
Section "Uninstall"
  nsExec::Exec 'taskkill /F /IM "${PRODUCT_EXE}" /T'
  Pop $0
  Sleep 600

  Delete "$DESKTOP\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\${PRODUCT_NAME}.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\使用说明.lnk"
  Delete "$SMPROGRAMS\${PRODUCT_NAME}\卸载 ${PRODUCT_NAME}.lnk"
  RMDir "$SMPROGRAMS\${PRODUCT_NAME}"

  RMDir /r "$INSTDIR\locales"
  RMDir /r "$INSTDIR\resources"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\*.exe"
  Delete "$INSTDIR\*.txt"
  Delete "$INSTDIR\*.html"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\使用说明.txt"

  DeleteRegKey HKLM "${APP_KEY}"
  DeleteRegKey HKLM "${REG_UNINST}"

  ; 询问是否保留下载记录
  MessageBox MB_YESNO|MB_ICONQUESTION "是否同时删除下载记录和配置文件？$\r$\n（下载好的文件不会被删除）" IDNO skipData
    RMDir /r "$APPDATA\liuguang-downloader"
    RMDir /r "$APPDATA\闪雷下载"
    RMDir /r "$APPDATA\shanglei-downloader"
    RMDir /r "$LOCALAPPDATA\liuguang-downloader"
    RMDir /r "$LOCALAPPDATA\shanglei-downloader"
  skipData:

  RMDir "$INSTDIR"
  ; 目录非空说明有残留（比如自建的下载文件），不强删
SectionEnd