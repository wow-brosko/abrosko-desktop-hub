param([Parameter(Mandatory)][string]$OutputPath)
# Build with Windows PowerShell 5.1 (Add-Type + csc); no external dependencies.
$ErrorActionPreference = 'Stop'
$OutputPath = [IO.Path]::GetFullPath($OutputPath)
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutputPath) | Out-Null
Add-Type -Path (Join-Path $PSScriptRoot 'ConsoleFreeRunner.cs') -ReferencedAssemblies @('System.dll', 'System.Core.dll') -OutputAssembly $OutputPath -OutputType WindowsApplication
