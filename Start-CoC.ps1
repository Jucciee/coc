param([switch]$Lan, [int]$Port = 3000, [string]$PublicUrl = '', [switch]$Tunnel)
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
$runtimePath = Join-Path $PSScriptRoot 'runtime\node.exe'
if (-not (Test-Path -LiteralPath $runtimePath)) {
    $runtimePath = (Get-Command node -ErrorAction Stop).Source
}
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'apps\server\dist\index.js'))) {
    Write-Host 'Build required: npm install, then npm run build.'
    exit 1
}
if ($Tunnel -and ($Lan -or $PublicUrl)) { throw 'Use -Tunnel by itself or with -Port. The Quick Tunnel supplies its own public URL.' }
if ($Lan) { $env:COC_HOST = '0.0.0.0' }
if ($PSBoundParameters.ContainsKey('Port')) { $env:COC_PORT = [string]$Port }
if ($PublicUrl) { $env:COC_PUBLIC_URL = $PublicUrl }
Write-Host 'CoC server starts here. Press Ctrl+C to stop and save.'
$runtimeArgs = @("--env-file-if-exists=$(Join-Path $PSScriptRoot '.env')", 'apps/server/dist/index.js')
if ($Tunnel) { $runtimeArgs += '--tunnel' }
& $runtimePath @runtimeArgs
exit $LASTEXITCODE
