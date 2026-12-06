<#
Creates a Start menu shortcut, "Agent Chrome - <account>", for every account in Agent Chrome's
accounts file. Each opens that account's profile as plain Chrome, with no automation attached: use
it to sign in to the account's sites and to 1Password, then close the window so agents can use the
profile again.

  powershell -ExecutionPolicy Bypass -File agent-chrome-shortcuts.ps1 [-Desktop]

-Desktop also puts the shortcuts on the desktop. Run it again after adding an account.
#>
param([switch]$Desktop)
$ErrorActionPreference = 'Stop'

$accountsFile = Join-Path $env:LOCALAPPDATA 'AgentChrome\accounts.json'
if (-not (Test-Path $accountsFile)) {
  Write-Error "No accounts file at $accountsFile. Copy plugin\agent-chrome.accounts.example.json there and fill it in."
  exit 1
}
$accounts = (Get-Content $accountsFile -Raw | ConvertFrom-Json).accounts

$chrome = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe' -ErrorAction SilentlyContinue).'(default)'
if (-not $chrome) { $chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe' }
if (-not (Test-Path $chrome)) { Write-Error 'Google Chrome is not installed.'; exit 1 }

$profiles = Join-Path $env:LOCALAPPDATA 'AgentChrome\Profiles'
$folders = @(Join-Path ([Environment]::GetFolderPath('Programs')) 'Agent Chrome')
if ($Desktop) { $folders += [Environment]::GetFolderPath('Desktop') }
$shell = New-Object -ComObject WScript.Shell
foreach ($folder in $folders) {
  New-Item -ItemType Directory -Force $folder | Out-Null
  foreach ($account in $accounts) {
    $name = "Agent Chrome - $($account.name)"
    $link = $shell.CreateShortcut((Join-Path $folder "$name.lnk"))
    $link.TargetPath = $chrome
    $link.Arguments = "--user-data-dir=`"$(Join-Path $profiles $account.name)`" --window-name=`"$name`" --no-first-run"
    $link.IconLocation = "$chrome,0"
    $link.Description = "Agent Chrome profile for $($account.name), for signing in by hand"
    $link.Save()
    "created $name in $folder"
  }
}
