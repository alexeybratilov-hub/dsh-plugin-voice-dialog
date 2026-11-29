# screenshot.ps1 - one PNG of a window (by title substring) or of the whole
# desktop, plus one line of JSON on stdout.
#
# ASCII only on purpose: this file is started as
#   powershell -NoProfile -ExecutionPolicy Bypass -File lib\pc\screenshot.ps1
# and must not depend on the console code page or on a BOM. Everything that a
# human reads (window titles, paths) is data, not source text.
#
# Output, one compact line:
#   { "path": "...", "width": 1024, "height": 768, "dpr": 1.25, "window": "..." }
# Failure:
#   { "error": "..." }   exit 1; window not found -> 2; unmeasurable area -> 3
#
# The image is written under -OutDir (default %USERPROFILE%\.dsh\voice-shots).
# Pixels never leave this process: stdout carries the path and the size only.
#
# Files are not kept forever: the host prunes the directory before every capture
# (see pruneScreenshots in lib/toolbox.js) - older than 24 hours first, then the
# oldest above 200 files. Running this script directly skips that housekeeping.
param(
  [string]$OutDir = '',
  [string]$Window = '',
  [switch]$Full
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Send-Result([hashtable]$Value) {
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 4))
}

$nativeSource = @'
using System;
using System.Runtime.InteropServices;

public struct VdRect {
  public int Left;
  public int Top;
  public int Right;
  public int Bottom;
}

public static class VdNative {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetDC(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out VdRect rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hWnd);
  [DllImport("gdi32.dll")] public static extern bool BitBlt(IntPtr hDest, int x, int y, int w, int h, IntPtr hSrc, int srcX, int srcY, uint rop);
  [DllImport("gdi32.dll")] public static extern int GetDeviceCaps(IntPtr hdc, int index);
}
'@

# Scale factor of the primary screen: 96 DPI is 1.0. Read before the process
# is marked DPI aware it would lie, so callers must run SetProcessDPIAware first.
function Get-ScreenDpr {
  $dc = [VdNative]::GetDC([IntPtr]::Zero)
  try {
    $dpi = [VdNative]::GetDeviceCaps($dc, 88)
    if ($dpi -le 0) { return 1.0 }
    return [math]::Round($dpi / 96.0, 2)
  } finally {
    [void][VdNative]::ReleaseDC([IntPtr]::Zero, $dc)
  }
}

# Per-window DPI (Windows 10 1607+). On an older build the entry point is
# missing, and the screen scale is the honest fallback.
function Get-WindowDpr([IntPtr]$Handle, [double]$Fallback) {
  try {
    $dpi = [VdNative]::GetDpiForWindow($Handle)
    if ($dpi -gt 0) { return [math]::Round($dpi / 96.0, 2) }
  } catch { }
  return $Fallback
}

try {
  Add-Type -AssemblyName System.Drawing
  if (-not ('VdNative' -as [type])) {
    Add-Type -TypeDefinition $nativeSource -Language CSharp | Out-Null
  }
  [void][VdNative]::SetProcessDPIAware()
  $screenDpr = Get-ScreenDpr

  if ($OutDir -eq '') { $OutDir = Join-Path $env:USERPROFILE '.dsh\voice-shots' }
  if (-not (Test-Path -LiteralPath $OutDir)) {
    [void](New-Item -ItemType Directory -Path $OutDir -Force)
  }

  $title = ''
  $width = 0
  $height = 0
  $dpr = $screenDpr
  $bitmap = $null
  $graphics = $null

  if ($Window -ne '') {
    # First visible window whose title contains the requested substring.
    $target = $null
    foreach ($candidate in (Get-Process)) {
      if ($candidate.MainWindowHandle -eq [IntPtr]::Zero) { continue }
      $candidateTitle = ''
      try { $candidateTitle = [string]$candidate.MainWindowTitle } catch { continue }
      if ($candidateTitle -eq '') { continue }
      if ($candidateTitle.IndexOf($Window, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $target = $candidate
        break
      }
    }
    if ($null -eq $target) {
      Send-Result @{ error = ('window not found: ' + $Window) }
      exit 2
    }
    $title = [string]$target.MainWindowTitle
    $handle = $target.MainWindowHandle
    $rect = New-Object VdRect
    if (-not [VdNative]::GetWindowRect($handle, [ref]$rect)) {
      Send-Result @{ error = 'GetWindowRect failed' }
      exit 3
    }
    $width = $rect.Right - $rect.Left
    $height = $rect.Bottom - $rect.Top
    if ($width -le 0 -or $height -le 0) {
      Send-Result @{ error = 'window has no visible area' }
      exit 3
    }
    $bitmap = New-Object System.Drawing.Bitmap -ArgumentList $width, $height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $hdc = $graphics.GetHdc()
    $printed = $false
    # PW_RENDERFULLCONTENT (2) also captures windows that are partly covered
    # by the compositor, unlike a plain screen copy of their rectangle.
    try { $printed = [VdNative]::PrintWindow($handle, $hdc, 2) } catch { $printed = $false }
    if (-not $printed) {
      $desktop = [VdNative]::GetDC([IntPtr]::Zero)
      try {
        [void][VdNative]::BitBlt($hdc, 0, 0, $width, $height, $desktop, $rect.Left, $rect.Top, 0x00CC0020)
      } finally {
        [void][VdNative]::ReleaseDC([IntPtr]::Zero, $desktop)
      }
    }
    $graphics.ReleaseHdc($hdc)
    $graphics.Dispose()
    $graphics = $null
    $dpr = Get-WindowDpr $handle $screenDpr
  } else {
    # Whole virtual desktop (all monitors), SRCCOPY from the desktop DC.
    $left = [VdNative]::GetSystemMetrics(76)
    $top = [VdNative]::GetSystemMetrics(77)
    $width = [VdNative]::GetSystemMetrics(78)
    $height = [VdNative]::GetSystemMetrics(79)
    if ($width -le 0 -or $height -le 0) {
      Send-Result @{ error = 'cannot measure the desktop' }
      exit 3
    }
    $bitmap = New-Object System.Drawing.Bitmap -ArgumentList $width, $height
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $hdc = $graphics.GetHdc()
    $desktop = [VdNative]::GetDC([IntPtr]::Zero)
    try {
      [void][VdNative]::BitBlt($hdc, 0, 0, $width, $height, $desktop, $left, $top, 0x00CC0020)
    } finally {
      [void][VdNative]::ReleaseDC([IntPtr]::Zero, $desktop)
    }
    $graphics.ReleaseHdc($hdc)
    $graphics.Dispose()
    $graphics = $null
  }

  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  $file = Join-Path $OutDir ($stamp + '.png')
  $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  $bitmap = $null

  Send-Result @{ path = $file; width = $width; height = $height; dpr = $dpr; window = $title }
  exit 0
} catch {
  if ($null -ne $bitmap) { try { $bitmap.Dispose() } catch { } }
  Send-Result @{ error = ('screenshot failed: ' + $_.Exception.Message) }
  exit 1
}
