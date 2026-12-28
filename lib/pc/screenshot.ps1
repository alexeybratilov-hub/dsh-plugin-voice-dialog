# screenshot.ps1 - one PNG of a window (by title substring) or of the whole
# desktop, plus one line of JSON on stdout.
#
# ASCII only on purpose: this file is started as
#   powershell -NoProfile -ExecutionPolicy Bypass -File lib\pc\screenshot.ps1
# and must not depend on the console code page or on a BOM. Everything that a
# human reads (window titles, paths) is data, not source text.
#
# Output, one compact line:
#   { "path": "...", "width": 1024, "height": 768, "dpr": 1.25, "window": "...",
#     "masked": 1, "masking": "uia" }
# Failure:
#   { "error": "..." }   exit 1; window not found -> 2; unmeasurable area -> 3
# Refusal by the block list (exit 2, the title is never repeated):
#   { "ok": false, "error": "blocked window" }
# Refusal because the password boxes could not be found (exit 4):
#   { "ok": false, "error": "masking unavailable" }
# Refusal because the walk over the windows ran out of its budget before it saw
# everything - a partial mask is not a mask (exit 4):
#   { "ok": false, "error": "masking truncated" }
#
# The image is written under -OutDir (default %USERPROFILE%\.dsh\voice-shots).
# Pixels never leave this process: stdout carries the path and the size only.
#
# Password fields are blacked out before the file exists. Their rectangles come
# from UI Automation (IsPassword) - the same source uia.ps1 reads. Masking is not
# optional: when UIA cannot answer, the picture is thrown away unsaved and the
# caller gets a refusal. A picture on disk that still shows a password cannot be
# taken back, so "no masking" must mean "no picture", not "a picture with a note".
#
# The block list is not a convenience either: this script takes the very first
# picture of a window, so it is the first place where a password manager or a
# bank could leak. The table is the one in lib/pc/blocked.txt (mirrored by
# lib/pc/blocklist.js), read from -BlockFile or from the file next to this
# script. Neither exists -> refusal, never a silent "the list is empty".
# For -Full the active window is what would land in the picture, so it is what
# the list judges.
#
# Files are not kept forever: the host prunes the directory before every capture
# (see pruneScreenshots in lib/toolbox.js) - older than 24 hours first, then the
# oldest above 200 files. Running this script directly skips that housekeeping.
param(
  [string]$OutDir = '',
  [string]$Window = '',
  [string]$BlockFile = '',
  [switch]$Full
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

function Send-Result([hashtable]$Value) {
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 4))
}

# Every refusal has the same shape, so the Node side only has to read the "error"
# field; the exit code tells a block-list refusal (2) from a missing mask (4).
function Send-Failure([string]$Message, [int]$Code = 2) {
  Send-Result @{ ok = $false; error = $Message }
  exit $Code
}

# ---------------------------------------------------------------- block list
# One table on disk, `lib/pc/blocked.txt`: one case-insensitive substring per
# line, '#' starts a comment, Cyrillic is written as \uXXXX escapes so the file
# stays ASCII. A .ps1 cannot import a JS module, so every guarding script reads
# the same file with its own copy of this small reader.
function Read-BlockTerms([string]$Path) {
  $terms = @()
  foreach ($line in (Get-Content -LiteralPath $Path -Encoding UTF8)) {
    $text = ([string]$line).Trim()
    if ($text -eq '' -or $text.StartsWith('#')) { continue }
    $terms += [regex]::Unescape($text)
  }
  return $terms
}

# -BlockFile wins; otherwise the copy next to this script. A file that was asked
# for but does not exist is not replaced by the default one: the caller asked for
# a specific list, and silently using another would be a different decision.
function Initialize-Blocklist([string]$Requested) {
  $path = $Requested
  if ($path -eq '') { $path = Join-Path $PSScriptRoot 'blocked.txt' }
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    Send-Failure ('block list not found: ' + $path)
  }
  $script:blockedTerms = @(Read-BlockTerms $path)
  # A table with no terms protects nothing: "no terms" is a refusal, never "every
  # window is allowed". Same rule as input.ps1.
  if (@($script:blockedTerms).Count -eq 0) {
    Send-Failure ('block list is empty: ' + $path)
  }
  $extra = [string]$env:VOICE_PC_BLOCKLIST
  if ($extra.Trim() -ne '') {
    foreach ($part in $extra.Split(',')) {
      $term = $part.Trim()
      if ($term -ne '') { $script:blockedTerms += $term }
    }
  }
}

# An empty title is not blocked: a nameless window tells nothing, and refusing
# "just in case" would break every ordinary window without a caption.
function Test-BlockedWindow([string]$Title) {
  if ($null -eq $Title -or $Title.Trim() -eq '') { return $false }
  foreach ($term in $script:blockedTerms) {
    if ($Title.IndexOf($term, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  return $false
}

# The term that forbids this title, or '' when the table allows it. The term is
# the caller's own table entry, so naming it leaks nothing about the window: the
# title itself still never leaves this process.
function Find-BlockedTerm([string]$Title) {
  if ($null -eq $Title -or $Title.Trim() -eq '') { return '' }
  foreach ($term in $script:blockedTerms) {
    if ($Title.IndexOf($term, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return [string]$term }
  }
  return ''
}

# ---------------------------------------------------------------- masking
# A screenshot is a copy of what the person has on screen, so the boxes that hold
# a password must be black before the PNG reaches the disk. Their rectangles come
# from UI Automation (IsPassword), exactly as uia.ps1 reads them; a .ps1 cannot
# import a module, so this is a small walk of its own instead of a second
# process per window (starting PowerShell once per top-level window would not fit
# in the tool timeout).
#
# Limits exist because a desktop has many windows and the tool waits for a
# result: the walk is depth limited, node limited, and every failure to read one
# element only loses that element.
# Running out of budget is not "the picture is mostly masked": it means some
# fields were never looked at, so the caller must throw the picture away. That is
# what the node limit is for - it bounds the work, it does not license a partial
# mask.
$script:maskDepthLimit = 12
$script:maskNodeLimit = 20000
$script:maskTruncated = $false

# Elements of one subtree that hold a password, in bitmap coordinates. Origin is
# the top left corner of the picture in screen pixels.
function Add-PasswordBoxes($Element, $Walker, [int]$OriginX, [int]$OriginY, $Boxes, [int]$Level) {
  if ($Level -gt $script:maskDepthLimit) { return }
  if ($script:maskBudget -le 0) { $script:maskTruncated = $true; return }
  $child = $null
  try { $child = $Walker.GetFirstChild($Element) } catch { return }
  while ($null -ne $child) {
    $script:maskBudget--
    if ($script:maskBudget -le 0) { $script:maskTruncated = $true; return }
    try {
      $current = $child.Current
      $password = $false
      try { $password = [bool]$current.IsPassword } catch { $password = $false }
      # A legacy MSAA provider (WinForms, many old controls) reports
      # IsPassword = false for a password field. ES_PASSWORD (0x0020) in the
      # window style is the deterministic answer, so its box is masked too.
      if (-not $password) {
        try {
          $nativeHandle = [long]$current.NativeWindowHandle
          if ($nativeHandle -ne 0) {
            $style = [VdNative]::GetWindowLong([IntPtr]$nativeHandle, -16)
            if (($style -band 0x0020) -ne 0) { $password = $true }
          }
        } catch { }
      }
      if ($password) {
        $rect = $current.BoundingRectangle
        $box = [ordered]@{
          x = [int][math]::Round($rect.X) - $OriginX
          y = [int][math]::Round($rect.Y) - $OriginY
          w = [int][math]::Round($rect.Width)
          h = [int][math]::Round($rect.Height)
        }
        # A zero-sized box would "mask" nothing while counting as masked.
        if ($box.w -gt 0 -and $box.h -gt 0) { [void]$Boxes.Add($box) }
      }
    } catch { }
    Add-PasswordBoxes $child $Walker $OriginX $OriginY $Boxes ($Level + 1)
    if ($script:maskBudget -le 0) { $script:maskTruncated = $true; return }
    try { $child = $Walker.GetNextSibling($child) } catch { return }
  }
}

# Password boxes for the picture that is about to be taken.
#
# `Handle` is the window the picture shows (a window shot); `Handle` = 0 means the
# whole desktop, and then every top-level window is walked except the ones the
# block list forbids - their content is not ours to look at.
#
# `ok = $false` with an empty list means "UIA did not answer", which is a
# different answer from "the window has no password fields" (`ok = $true`, no
# boxes): the caller refuses the picture, never calls it zero masked.
# `truncated = $true` means the walk ran out of budget before it saw everything:
# the picture is refused for the same reason - a partial mask is not a mask.
function Get-MaskBoxes([IntPtr]$Handle, [int]$OriginX, [int]$OriginY) {
  try { Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes } catch {
    return @{ ok = $false; boxes = @(); truncated = $false }
  }
  $root = $null
  try { $root = [System.Windows.Automation.AutomationElement]::RootElement } catch {
    return @{ ok = $false; boxes = @(); truncated = $false }
  }
  $script:maskTruncated = $false
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $boxes = New-Object System.Collections.ArrayList
  if ($Handle -ne [IntPtr]::Zero) {
    # The window shot: the very handle the picture was rendered from.
    $target = $null
    try { $target = [System.Windows.Automation.AutomationElement]::FromHandle($Handle) } catch { $target = $null }
    if ($null -eq $target) { return @{ ok = $false; boxes = @(); truncated = $false } }
    $script:maskBudget = $script:maskNodeLimit
    Add-PasswordBoxes $target $walker $OriginX $OriginY $boxes 1
    return @{ ok = $true; boxes = @($boxes.ToArray()); truncated = $script:maskTruncated }
  }
  $children = $null
  try {
    $children = $root.FindAll(
      [System.Windows.Automation.TreeScope]::Children,
      [System.Windows.Automation.Condition]::TrueCondition
    )
  } catch {
    return @{ ok = $false; boxes = @(); truncated = $false }
  }
  foreach ($element in $children) {
    try {
      $title = [string]$element.Current.Name
      if ($title.Trim() -eq '') { continue }
      # A forbidden window is not read at all. The shot itself is already
      # refused when such a window is visible (Test-BlockedVisibleWindow), so
      # this is the second line of defence: the table and the walk must agree.
      if (Test-BlockedWindow $title) { continue }
      $script:maskBudget = $script:maskNodeLimit
      Add-PasswordBoxes $element $walker $OriginX $OriginY $boxes 1
    } catch { continue }
  }
  return @{ ok = $true; boxes = @($boxes.ToArray()); truncated = $script:maskTruncated }
}

# Kill the password content of a finished bitmap: black rectangles over every
# box UIA reported. Returns how many boxes were filled.
function Set-MaskOnBitmap($Bitmap, $Boxes) {
  if ($null -eq $Boxes -or $Boxes.Count -eq 0) { return 0 }
  $filled = 0
  $graphics = [System.Drawing.Graphics]::FromImage($Bitmap)
  try {
    foreach ($box in $Boxes) {
      try {
        $graphics.FillRectangle([System.Drawing.Brushes]::Black, [int]$box.x, [int]$box.y, [int]$box.w, [int]$box.h)
        $filled++
      } catch { }
    }
  } finally {
    $graphics.Dispose()
  }
  return $filled
}

$nativeSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public struct VdRect {
  public int Left;
  public int Top;
  public int Right;
  public int Bottom;
}

public delegate bool VdEnumWindowsProc(IntPtr hWnd, IntPtr lParam);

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
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool EnumWindows(VdEnumWindowsProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);

  // Captions of every visible top-level window. A picture of the whole desktop
  // shows all of them, so the block list has to judge all of them, not just the
  // active one; nothing but the captions is read here.
  public static string[] VisibleWindowTitles() {
    var titles = new System.Collections.Generic.List<string>();
    EnumWindows(delegate(IntPtr handle, IntPtr param) {
      if (!IsWindowVisible(handle)) return true;
      int length = GetWindowTextLength(handle);
      if (length <= 0) return true;
      StringBuilder text = new StringBuilder(length + 1);
      GetWindowText(handle, text, text.Capacity);
      titles.Add(text.ToString());
      return true;
    }, IntPtr.Zero);
    return titles.ToArray();
  }
}
'@

# Which table term forbids a window that is visible right now?
#
# A full-desktop picture contains every visible window, so a password manager in
# the background leaks exactly like one in front; the table is checked against
# every caption Windows reports, and the content is never read. The active window
# needs no separate check: it is visible and therefore in the same list.
#
# Returns the matched term (the caller's own table entry), '' when nothing
# matches, and $null when the window list could not be read at all - and that
# last case is a refusal too, because "could not tell" is not "clean".
function Get-BlockedVisibleRule {
  $titles = $null
  try { $titles = @([VdNative]::VisibleWindowTitles()) } catch { return $null }
  foreach ($candidate in $titles) {
    $term = Find-BlockedTerm ([string]$candidate)
    if ($term -ne '') { return $term }
  }
  return ''
}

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
  # Before anything is captured: no block list, no picture.
  Initialize-Blocklist $BlockFile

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
  # Password boxes in picture coordinates, collected before the capture: no
  # rectangles - no picture at all (see the check right after each branch).
  $mask = $null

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
    # The list judges the window that was actually found, not the substring the
    # caller asked for - and the refusal never repeats the title.
    if (Test-BlockedWindow $title) { Send-Failure 'blocked window' }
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
    # Mask first, capture second: a picture without known password boxes is a
    # leak, and it must not even reach the disk. Origin is the window corner.
    $mask = Get-MaskBoxes $handle $rect.Left $rect.Top
    if (-not $mask.ok) { Send-Failure 'masking unavailable' 4 }
    if ($mask.truncated) { Send-Failure 'masking truncated' 4 }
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
    # Every visible window ends up in the picture, so every visible window is
    # judged before the copy is made - a password manager in the background is
    # as much of a leak as the active window. The matched term is named in the
    # refusal (a broad rule like "bank" explains why); the window title is not.
    $rule = Get-BlockedVisibleRule
    if ($null -eq $rule) { Send-Failure 'blocked window' }
    if ($rule -ne '') {
      Send-Result @{ ok = $false; error = 'blocked window'; rule = $rule }
      exit 2
    }
    $left = [VdNative]::GetSystemMetrics(76)
    $top = [VdNative]::GetSystemMetrics(77)
    $width = [VdNative]::GetSystemMetrics(78)
    $height = [VdNative]::GetSystemMetrics(79)
    if ($width -le 0 -or $height -le 0) {
      Send-Result @{ error = 'cannot measure the desktop' }
      exit 3
    }
    # Mask first, capture second: see the window branch.
    $mask = Get-MaskBoxes ([IntPtr]::Zero) $left $top
    if (-not $mask.ok) { Send-Failure 'masking unavailable' 4 }
    if ($mask.truncated) { Send-Failure 'masking truncated' 4 }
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

  # Password boxes are blacked out before the file exists: the picture is made,
  # the rectangles were collected before it, and a copy on disk that still shows
  # a password cannot be taken back.
  $masked = Set-MaskOnBitmap $bitmap $mask.boxes
  $masking = 'uia'

  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  $file = Join-Path $OutDir ($stamp + '.png')
  $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)
  $bitmap.Dispose()
  $bitmap = $null

  Send-Result @{
    path = $file
    width = $width
    height = $height
    dpr = $dpr
    window = $title
    masked = $masked
    masking = $masking
  }
  exit 0
} catch {
  if ($null -ne $bitmap) { try { $bitmap.Dispose() } catch { } }
  Send-Result @{ error = ('screenshot failed: ' + $_.Exception.Message) }
  exit 1
}
