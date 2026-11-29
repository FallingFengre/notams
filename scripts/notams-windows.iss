#ifndef AppVersion
  #error AppVersion is required
#endif

[Setup]
AppId={{849DA747-1549-4EB5-9B43-CC39AA5F850A}
AppName=NOTAMS
AppVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\NOTAMS
DefaultGroupName=NOTAMS
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir=..\dist
OutputBaseFilename=NOTAMS-Windows-x64-setup
SetupIconFile=..\icon.ico
UninstallDisplayIcon={app}\notamChecker.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
DisableProgramGroupPage=yes
AllowNoIcons=yes

[Files]
; Preserve manually edited defaults in a previously unpacked installation.
Source: "..\dist\notamChecker\_internal\config.ini"; DestDir: "{app}\_internal"; Flags: onlyifdoesntexist
Source: "..\dist\notamChecker\_internal\*"; DestDir: "{app}\_internal"; Excludes: "\config.ini"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\dist\notamChecker\notamChecker.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\NOTAMS"; Filename: "{app}\notamChecker.exe"
