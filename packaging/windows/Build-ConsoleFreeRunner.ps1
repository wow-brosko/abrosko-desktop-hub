param([Parameter(Mandatory)][string]$OutputPath)
# Build with Windows PowerShell 5.1 (Add-Type + csc); no external dependencies.
# System.Web.Extensions: JSON validation of the saved tokenRef (JavaScriptSerializer).
$ErrorActionPreference = 'Stop'
$OutputPath = [IO.Path]::GetFullPath($OutputPath)
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $OutputPath) | Out-Null
Add-Type -Path (Join-Path $PSScriptRoot 'ConsoleFreeRunner.cs') -ReferencedAssemblies @('System.dll', 'System.Core.dll', 'System.Web.Extensions.dll') -OutputAssembly $OutputPath -OutputType WindowsApplication
