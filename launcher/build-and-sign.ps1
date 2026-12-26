<#
.SYNOPSIS
  编译并用本机个人开发者证书为 XiaoJingStudio.exe 签名（减少 Windows SmartScreen / 未签名拦截）。
.DESCRIPTION
  首次运行会在 CurrentUser\My 创建一张有效期 5 年的本机代码签名证书，并请求将其公钥加入 CurrentUser\Root 与 CurrentUser\TrustedPublisher。
  请在弹出的 Windows 证书确认窗口中点击「是」。
#>
param(
  [switch]$SignOnly
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$exe  = Join-Path $root 'XiaoJingStudio.exe'
$cs   = Join-Path $PSScriptRoot 'XiaoJingStudio.cs'
$ico  = Join-Path $root 'ui\xiaojing.ico'
$csc  = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not $SignOnly) {
  if (Get-Process -Name 'XiaoJingStudio' -ErrorAction SilentlyContinue) {
    throw 'XiaoJingStudio.exe 正在运行，请先退出后再重新编译（或传 -SignOnly 仅对已有 exe 签名）'
  }
  $cscArgs = @(
    '/nologo', '/target:winexe', "/out:$exe",
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Net.Http.dll',
    "/r:$root\Microsoft.Web.WebView2.Core.dll",
    "/r:$root\Microsoft.Web.WebView2.WinForms.dll"
  )
  if (Test-Path $ico) { $cscArgs += "/win32icon:$ico" }
  $cscArgs += $cs
  & $csc @cscArgs
  if ($LASTEXITCODE -ne 0) { throw "csc 编译失败 (exit=$LASTEXITCODE)" }
}

if (-not (Test-Path $exe)) { throw "找不到目标文件：$exe" }

$subject = 'CN=XiaoJing Studio Local Dev'
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
  Where-Object { $_.Subject -eq $subject -and $_.NotAfter -gt (Get-Date).AddDays(30) } |
  Sort-Object NotAfter -Descending |
  Select-Object -First 1

if (-not $cert) {
  $cert = New-SelfSignedCertificate `
    -Type CodeSigningCert `
    -Subject $subject `
    -CertStoreLocation 'Cert:\CurrentUser\My' `
    -NotAfter (Get-Date).AddYears(5) `
    -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256
  Write-Host "[CERT] 已新建本机代码签名证书：$($cert.Thumbprint)"
}

$cerPath = Join-Path $env:TEMP 'XiaoJingStudio-LocalDev.cer'
Export-Certificate -Cert $cert -FilePath $cerPath -Force | Out-Null
try {
  $inPub = Get-ChildItem Cert:\CurrentUser\TrustedPublisher | Where-Object { $_.Thumbprint -eq $cert.Thumbprint }
  if (-not $inPub) { Import-Certificate -FilePath $cerPath -CertStoreLocation 'Cert:\CurrentUser\TrustedPublisher' | Out-Null }
  $inRoot = Get-ChildItem Cert:\CurrentUser\Root | Where-Object { $_.Thumbprint -eq $cert.Thumbprint }
  if (-not $inRoot) { Import-Certificate -FilePath $cerPath -CertStoreLocation 'Cert:\CurrentUser\Root' | Out-Null }
} finally {
  Remove-Item -Force $cerPath -ErrorAction SilentlyContinue
}

$sig = Set-AuthenticodeSignature -FilePath $exe -Certificate $cert -HashAlgorithm SHA256
Write-Host "[SIGN] Status=$($sig.Status) Thumbprint=$($cert.Thumbprint)"
if ($sig.Status -ne 'Valid') {
  Write-Warning "签名状态为 $($sig.Status)：$($sig.StatusMessage)"
}
