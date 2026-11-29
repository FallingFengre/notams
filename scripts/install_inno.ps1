# Install the portable compiler into a disposable build directory.
param([Parameter(Mandatory = $true)][string]$Destination)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$download = Join-Path ([IO.Path]::GetTempPath()) ("inno-" + [guid]::NewGuid() + ".exe")
try {
    Invoke-WebRequest -Uri 'https://github.com/jrsoftware/issrc/releases/download/is-6_7_4/innosetup-6.7.4.exe' -OutFile $download
    $expected = 'a549929319f9120716677c685535ca4671e4b937b5fdc87e2585f32d8eb30e8c'
    if ((Get-FileHash $download -Algorithm SHA256).Hash -ne $expected) {
        throw 'Inno Setup compiler checksum mismatch'
    }
    $install = Start-Process $download -ArgumentList "/PORTABLE=1 /CURRENTUSER /VERYSILENT /NORESTART /SUPPRESSMSGBOXES /DIR=""$Destination""" -Wait -PassThru
    if ($install.ExitCode -ne 0 -or !(Test-Path "$Destination\ISCC.exe")) {
        throw "Inno Setup compiler installation failed ($($install.ExitCode))"
    }
} finally {
    Remove-Item $download -Force -ErrorAction SilentlyContinue
}
