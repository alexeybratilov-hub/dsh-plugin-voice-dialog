# input.ps1 - one input action on the desktop: a mouse click, typing, a hotkey,
# scrolling, or bringing a window to the foreground. One line of JSON on stdout.
#
# ASCII only on purpose (see screenshot.ps1): the file is started as
#   powershell -NoProfile -ExecutionPolicy Bypass -File lib\pc\input.ps1 -Action ...
# and must not depend on the console code page or on a BOM. The only non-ASCII
# data that passes through is the typed text (read from -TextFile, UTF-8) and
# window titles, which are data, not source.
#
# Output, one compact line:
#   { "ok": true, "action": "click",  "x": 320, "y": 240, "hwnd": 1234 }
#   { "ok": true, "action": "move",   "x": 320, "y": 240 }
#   { "ok": true, "action": "scroll", "delta": 120 }
#   { "ok": true, "action": "type",   "chars": 10, "usedClipboard": true, "restored": true }
#   { "ok": true, "action": "key",    "keys": "^s", "requested": "ctrl+s" }
#   { "ok": true, "action": "focus",  "hwnd": 1234, "title": "..." }   (allowed window only)
# Failure:
#   { "ok": false, "error": "..." }   exit 2
#
# Coordinates are physical screen pixels - the same space uia.ps1 reports - so
# the process marks itself DPI aware before anything else. There is no guessing
# here: the caller passes explicit coordinates and nothing is derived.
# Coordinates alone do not name a window, so every action that lands on the
# desktop also takes -Window (a title substring) or -Hwnd (a handle): a click
# without a target is an argument error, not a press wherever the pointer is.
#
# The block list is not stored in this file: it is the table in
# lib/pc/blocked.txt (mirrored by lib/pc/blocklist.js). The host passes
# -BlockFile with its own copy; without the argument the file next to this script
# is used. Neither exists -> refusal, and an existing table with zero substrings
# is refused the same way: a file that protects nothing is exactly what an
# emptied or truncated list looks like, so "empty" is not "everything allowed".
# A security file that vanished must not silently open the desktop, and no switch
# turns the check off. What a copy of the list cannot tell is where the input
# will land, so the checks are placed where the answer is known:
#   - click/doubleclick/rightclick take the target window and judge the window
#     under the point (WindowFromPoint, compared by root ancestor): a point that
#     does not belong to the target is refused with "point not in target window"
#     and no button goes down. The same checks run again right before the press:
#     between the decision and the press the target can move and the foreground
#     can change (TOCTOU);
#   - type/key with a target (-Hwnd from the focus step, or -Window) check that
#     the foreground window is still that target: text and keys go wherever the
#     focus is, so another window means refusal, not a retry;
#   - focus judges the target window it is about to bring up, not the current
#     foreground one - switching to a window is the whole point of the action;
#   - type/key/scroll without a target judge the foreground window, because they
#     go wherever the focus is.
# A protected window means {"ok":false,"error":"blocked window"} and no action at
# all; the title of that window is never repeated anywhere.
#
# Typing goes through the clipboard, not through SendKeys: SendKeys cannot
# reliably produce Cyrillic (or any non-ANSI character), while a clipboard paste
# reaches any edit control unchanged. The previous text clipboard is read first
# and put back after the paste; Windows cannot restore an image/bitmap clipboard,
# so in that case the typed text stays on the clipboard and "restored" is false.
#
# -DryRun validates and normalizes without touching the desktop (tests use it).
# -TestPress is a second test seam, for the repeat check inside the press loop
# only: it runs the very same checks, moves no cursor and presses nothing, and
# the target that check sees is already lost (0), as if the window had gone from
# under the point between the decision and the press. The host never passes it,
# and it can only ever produce a refusal or a no-op - never a press.
param(
  [string]$Action = '',
  [string]$X = '',
  [string]$Y = '',
  [string]$Delta = '',
  [string]$TextFile = '',
  [string]$Keys = '',
  [string]$Hwnd = '',
  [string]$Window = '',
  [string]$BlockFile = '',
  [switch]$Double,
  [switch]$DryRun,
  [switch]$TestPress
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# Mouse event flags (winuser.h).
$MOUSEEVENTF_LEFTDOWN = 0x0002
$MOUSEEVENTF_LEFTUP = 0x0004
$MOUSEEVENTF_RIGHTDOWN = 0x0008
$MOUSEEVENTF_RIGHTUP = 0x0010
$MOUSEEVENTF_WHEEL = 0x0800
# SW_RESTORE: un-minimize, and also activate a window that is already visible.
$SW_RESTORE = 9
# Windows counts two clicks as a double click only inside this gap; 30 ms is far
# below the default double-click time and still a separate press for the target.
$DOUBLE_CLICK_GAP_MS = 30
# Long enough for the target application to paste before the clipboard is put back.
$PASTE_SETTLE_MS = 120
$CLIPBOARD_SETTLE_MS = 30
$FOCUS_SETTLE_MS = 150

function Send-Result([hashtable]$Value) {
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 4))
}

# Every refusal has the same shape and the same exit code, so the Node side only
# has to read the "error" field. exit inside a function is not caught by an
# enclosing catch in Windows PowerShell, so the caller can rely on it.
function Send-Failure([string]$Message) {
  Send-Result @{ ok = $false; error = $Message }
  exit 2
}

$nativeSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public struct VdPoint {
  public int X;
  public int Y;
}

public static class VdInputApi {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(int flags, int dx, int dy, int data, IntPtr extra);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(VdPoint point);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint flags);
}
'@

function Get-WindowTitle([IntPtr]$Handle) {
  if ($Handle -eq [IntPtr]::Zero) { return '' }
  $length = [VdInputApi]::GetWindowTextLength($Handle)
  if ($length -le 0) { return '' }
  $buffer = New-Object System.Text.StringBuilder ($length + 1)
  [void][VdInputApi]::GetWindowText($Handle, $buffer, $buffer.Capacity)
  return $buffer.ToString()
}

function Get-IntValue([string]$Text, [string]$Name) {
  $parsed = 0
  if ($Text -eq '' -or -not [int]::TryParse($Text, [ref]$parsed)) {
    Send-Failure ($Name + ' must be an integer: ' + $Text)
  }
  return $parsed
}

# ---------------------------------------------------------------- block list
# One table on disk, `lib/pc/blocked.txt`: one case-insensitive substring per
# line, '#' starts a comment, Cyrillic is written as \uXXXX escapes so the file
# stays ASCII. The same reader lives in screenshot.ps1, uia.ps1 and ocr.ps1: a
# .ps1 cannot import a JS module, and the table itself is not duplicated.
function Read-BlockTerms([string]$Path) {
  $terms = @()
  foreach ($line in (Get-Content -LiteralPath $Path -Encoding UTF8)) {
    $text = ([string]$line).Trim()
    if ($text -eq '' -or $text.StartsWith('#')) { continue }
    $terms += [regex]::Unescape($text)
  }
  return $terms
}

# -BlockFile wins; otherwise the copy next to this script. A missing table is a
# refusal, and so is a table with no terms at all: both mean "nothing protects
# this desktop", and neither may be read as "every window is allowed".
function Resolve-BlockFile([string]$Requested) {
  $path = $Requested
  if ($path -eq '') { $path = Join-Path $PSScriptRoot 'blocked.txt' }
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    Send-Failure ('block list not found: ' + $path)
  }
  $resolved = (Resolve-Path -LiteralPath $path).Path
  if (@(Read-BlockTerms $resolved).Count -eq 0) {
    Send-Failure ('block list is empty: ' + $resolved)
  }
  return $resolved
}

# The list is re-read for every check on purpose: the host may rewrite it while
# the plugin runs, and a check against a cached copy would be a check against a
# list that no longer exists.
function Assert-TitleAllowed([string]$Title) {
  if ($null -eq $Title -or $Title.Trim() -eq '') { return }
  foreach ($term in (Read-BlockTerms $script:blockPath)) {
    if ($Title.IndexOf($term, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      # The title of a protected window never leaves this process: not to the
      # model, not to the journal.
      Send-Failure 'blocked window'
    }
  }
}

function Assert-ActiveWindowAllowed {
  Assert-TitleAllowed (Get-WindowTitle ([VdInputApi]::GetForegroundWindow()))
}

# Where a press would land: WindowFromPoint returns the deepest child, while the
# caller names a top-level window, so both sides are compared by their root
# ancestor - the same root the title is taken from. 0 means "no window at all".
function Get-RootHandle([IntPtr]$Handle) {
  if ([long]$Handle -eq 0) { return [long]0 }
  $root = [VdInputApi]::GetAncestor($Handle, 2)
  if ([long]$root -eq 0) { return [long]$Handle }
  return [long]$root
}

function Get-PointWindowHandle([int]$Left, [int]$Top) {
  $point = New-Object VdPoint
  $point.X = $Left
  $point.Y = $Top
  return (Get-RootHandle ([VdInputApi]::WindowFromPoint($point)))
}

# A press belongs to the window the caller named and to nothing else. The point
# is asked again here, so a point that slid onto another window - because the
# target moved, or because it was never inside it - is a refusal, not a click
# into whatever happens to be there.
function Assert-PointInTargetWindow([IntPtr]$Target, [int]$Left, [int]$Top) {
  if ((Get-PointWindowHandle $Left $Top) -ne (Get-RootHandle $Target)) {
    Send-Failure 'point not in target window'
  }
}

# Everything a press must pass before it is sent: the target window is not in the
# block list, the point belongs to that window, and the foreground window is not
# in the list either. Called from the action (so -DryRun runs the same checks) and
# again from Invoke-MouseButton right before the button goes down.
function Assert-ClickAllowed([IntPtr]$Target, [int]$Left, [int]$Top) {
  Assert-TitleAllowed (Get-WindowTitle $Target)
  Assert-PointInTargetWindow $Target $Left $Top
  Assert-ActiveWindowAllowed
}

# The target is a promise: type and key go to the window that has the focus, so
# the window named by the caller (the one that was just focused) must still be
# the foreground window. Another window means the text would land elsewhere.
function Assert-ForegroundTarget([IntPtr]$Handle) {
  Assert-TitleAllowed (Get-WindowTitle $Handle)
  if ([long][VdInputApi]::GetForegroundWindow() -ne [long]$Handle) {
    Send-Failure 'target window is not foreground'
  }
}

# Press and release one mouse button at an absolute screen point. The pointer is
# placed with SetCursorPos; mouse_event without MOUSEEVENTF_MOVE ignores dx/dy,
# so the two calls cannot disagree about where the click lands.
function Invoke-MouseButton([IntPtr]$Target, [int]$Left, [int]$Top, [int]$Down, [int]$Up, [int]$Times) {
  # -TestPress: the repeat check below runs against a lost target (0) and nothing
  # in this function touches the desktop. Removing the check makes such a run
  # answer ok:true instead of "point not in target window" - that is what the
  # test in tests/pc-input-tools.test.js watches (and a live press is one-way, so
  # there is no other way to exercise it).
  $guardTarget = $Target
  if ($TestPress) { $guardTarget = [IntPtr]::Zero }
  for ($index = 0; $index -lt $Times; $index++) {
    if (-not $TestPress) {
      if (-not [VdInputApi]::SetCursorPos($Left, $Top)) {
        Send-Failure ('cannot move the cursor to ' + $Left + ',' + $Top)
      }
    }
    if ($index -gt 0) { Start-Sleep -Milliseconds $DOUBLE_CLICK_GAP_MS }
    # Repeated here, immediately before the press: between the action's own check
    # and this line the pointer moved and the foreground window may have changed
    # (TOCTOU). A refusal exits before the button goes down.
    Assert-ClickAllowed $guardTarget $Left $Top
    if ($TestPress) { continue }
    [VdInputApi]::mouse_event($Down, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 10
    [VdInputApi]::mouse_event($Up, 0, 0, 0, [IntPtr]::Zero)
    Start-Sleep -Milliseconds 10
  }
}

# One token of a key name in SendKeys syntax. SendKeys has no Windows key, so the
# win/cmd/meta prefix is refused instead of being silently dropped.
function Get-SendKeysName([string]$Token, [string]$Spec) {
  $special = @{
    'enter' = '{ENTER}'
    'tab' = '{TAB}'
    'esc' = '{ESC}'
    'escape' = '{ESC}'
    'space' = ' '
    'backspace' = '{BACKSPACE}'
    'delete' = '{DELETE}'
    'del' = '{DELETE}'
    'up' = '{UP}'
    'down' = '{DOWN}'
    'left' = '{LEFT}'
    'right' = '{RIGHT}'
    'home' = '{HOME}'
    'end' = '{END}'
  }
  if ($special.ContainsKey($Token)) { return $special[$Token] }
  if ($Token -match '^f([1-9]|1[0-2])$') { return ('{F' + $Token.Substring(1) + '}') }
  if ($Token -match '^[a-z0-9]$') { return $Token }
  Send-Failure ('unsupported key: ' + $Spec)
}

# "ctrl+shift+esc" -> "^+{ESC}". Modifiers first, then exactly one key; anything
# else is a refusal, because guessing what the caller meant is how a "harmless"
# hotkey turns into something else.
function ConvertTo-SendKeys([string]$Spec) {
  if ($Spec -eq '') { Send-Failure 'keys are required' }
  $modifiers = ''
  $name = ''
  foreach ($token in ($Spec.ToLowerInvariant().Split('+'))) {
    $part = $token.Trim()
    if ($part -eq '' -or $name -ne '') { Send-Failure ('unsupported key: ' + $Spec) }
    if ($part -eq 'ctrl' -or $part -eq 'control') { $modifiers += '^'; continue }
    if ($part -eq 'alt') { $modifiers += '%'; continue }
    if ($part -eq 'shift') { $modifiers += '+'; continue }
    if ($part -eq 'win' -or $part -eq 'windows' -or $part -eq 'meta' -or $part -eq 'cmd') {
      Send-Failure ('unsupported key: ' + $Spec)
    }
    $name = Get-SendKeysName $part $Spec
  }
  if ($name -eq '') { Send-Failure ('unsupported key: ' + $Spec) }
  return ($modifiers + $name)
}

function Resolve-TargetWindow {
  if ($Hwnd -ne '') {
    $value = [long]0
    if (-not [long]::TryParse($Hwnd, [ref]$value) -or $value -le 0) {
      Send-Failure ('hwnd must be a positive integer: ' + $Hwnd)
    }
    $handle = [IntPtr]$value
    if (-not [VdInputApi]::IsWindow($handle)) { Send-Failure ('window not found: hwnd ' + $Hwnd) }
    return $handle
  }
  if ($Window -eq '') { Send-Failure 'window or hwnd is required' }
  foreach ($candidate in (Get-Process)) {
    if ($candidate.MainWindowHandle -eq [IntPtr]::Zero) { continue }
    $title = ''
    try { $title = [string]$candidate.MainWindowTitle } catch { continue }
    if ($title -eq '') { continue }
    if ($title.IndexOf($Window, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
      return $candidate.MainWindowHandle
    }
  }
  Send-Failure ('window not found: ' + $Window)
}

try {
  Add-Type -TypeDefinition $nativeSource -Language CSharp | Out-Null
  # Must happen before any coordinate is used: without it the process sees
  # logical (scaled) pixels and every click lands somewhere else.
  [void][VdInputApi]::SetProcessDPIAware()

  if ($Action -eq '') { Send-Failure 'action is required' }
  $known = @('click', 'doubleclick', 'rightclick', 'type', 'key', 'focus', 'move', 'scroll')
  if ($known -notcontains $Action) { Send-Failure ('unsupported action: ' + $Action) }

  # No table, no input: the list is resolved once, and a missing one is a refusal.
  $script:blockPath = Resolve-BlockFile $BlockFile

  # Every action that goes wherever the focus is asks the list about the
  # foreground window first. Clicks check the window under the point as well (and
  # repeat both checks right before the press); focus checks the window it is
  # about to bring up, because that is the window the action targets.
  if ($Action -eq 'type' -or $Action -eq 'key' -or $Action -eq 'scroll') {
    Assert-ActiveWindowAllowed
  }

  switch ($Action) {
    'click' {
      $left = Get-IntValue $X 'x'
      $top = Get-IntValue $Y 'y'
      # No target, no click: coordinates do not say which window they belong to.
      $target = Resolve-TargetWindow
      $times = 1
      if ($Double) { $times = 2 }
      Assert-ClickAllowed $target $left $top
      if (-not $DryRun) { Invoke-MouseButton $target $left $top $MOUSEEVENTF_LEFTDOWN $MOUSEEVENTF_LEFTUP $times }
      Send-Result @{ ok = $true; action = 'click'; x = $left; y = $top; hwnd = [long]$target }
    }
    'doubleclick' {
      $left = Get-IntValue $X 'x'
      $top = Get-IntValue $Y 'y'
      $target = Resolve-TargetWindow
      Assert-ClickAllowed $target $left $top
      if (-not $DryRun) { Invoke-MouseButton $target $left $top $MOUSEEVENTF_LEFTDOWN $MOUSEEVENTF_LEFTUP 2 }
      Send-Result @{ ok = $true; action = 'doubleclick'; x = $left; y = $top; hwnd = [long]$target }
    }
    'rightclick' {
      $left = Get-IntValue $X 'x'
      $top = Get-IntValue $Y 'y'
      $target = Resolve-TargetWindow
      $times = 1
      if ($Double) { $times = 2 }
      Assert-ClickAllowed $target $left $top
      if (-not $DryRun) { Invoke-MouseButton $target $left $top $MOUSEEVENTF_RIGHTDOWN $MOUSEEVENTF_RIGHTUP $times }
      Send-Result @{ ok = $true; action = 'rightclick'; x = $left; y = $top; hwnd = [long]$target }
    }
    'move' {
      $left = Get-IntValue $X 'x'
      $top = Get-IntValue $Y 'y'
      if (-not $DryRun) {
        if (-not [VdInputApi]::SetCursorPos($left, $top)) {
          Send-Failure ('cannot move the cursor to ' + $left + ',' + $top)
        }
      }
      Send-Result @{ ok = $true; action = 'move'; x = $left; y = $top }
    }
    'scroll' {
      $deltaValue = Get-IntValue $Delta 'delta'
      if ($deltaValue -eq 0) { Send-Failure 'delta must not be zero' }
      # Positive delta is a wheel turn away from the user, which scrolls up.
      if (-not $DryRun) { [VdInputApi]::mouse_event($MOUSEEVENTF_WHEEL, 0, 0, $deltaValue, [IntPtr]::Zero) }
      Send-Result @{ ok = $true; action = 'scroll'; delta = $deltaValue }
    }
    'key' {
      # With a named target the focus must still be there: the Node side focuses
      # first and passes the handle back, so a window switch is a refusal.
      if ($Hwnd -ne '' -or $Window -ne '') { Assert-ForegroundTarget (Resolve-TargetWindow) }
      $normalized = ConvertTo-SendKeys $Keys
      if (-not $DryRun) {
        Add-Type -AssemblyName System.Windows.Forms
        [System.Windows.Forms.SendKeys]::SendWait($normalized)
      }
      Send-Result @{ ok = $true; action = 'key'; keys = $normalized; requested = $Keys }
    }
    'type' {
      if ($Hwnd -ne '' -or $Window -ne '') { Assert-ForegroundTarget (Resolve-TargetWindow) }
      if ($TextFile -eq '') { Send-Failure 'text file is required' }
      if (-not (Test-Path -LiteralPath $TextFile -PathType Leaf)) {
        Send-Failure ('text file not found: ' + $TextFile)
      }
      # UTF-8 with BOM detection: a hand-edited file is still read as text.
      $text = [System.IO.File]::ReadAllText($TextFile, [System.Text.Encoding]::UTF8)
      if ($text.Length -eq 0) { Send-Failure 'text file is empty' }
      $previous = ''
      $havePrevious = $false
      if (-not $DryRun) {
        Add-Type -AssemblyName System.Windows.Forms
        try {
          $current = Get-Clipboard -Raw -ErrorAction Stop
          if ($null -ne $current) {
            $previous = [string]$current
            $havePrevious = $previous.Length -gt 0
          }
        } catch { }
        Set-Clipboard -Value $text -ErrorAction Stop
        Start-Sleep -Milliseconds $CLIPBOARD_SETTLE_MS
        [System.Windows.Forms.SendKeys]::SendWait('^v')
        Start-Sleep -Milliseconds $PASTE_SETTLE_MS
        if ($havePrevious) {
          try { Set-Clipboard -Value $previous -ErrorAction Stop } catch { }
        }
      }
      Send-Result @{ ok = $true; action = 'type'; chars = $text.Length; usedClipboard = $true; restored = $havePrevious }
    }
    'focus' {
      $handle = Resolve-TargetWindow
      $title = Get-WindowTitle $handle
      # The target, not the current foreground window: switching to a window is
      # what this action is for. A protected target is refused before anything is
      # restored or activated, and its title is not repeated in the answer.
      Assert-TitleAllowed $title
      if (-not $DryRun) {
        [void][VdInputApi]::ShowWindow($handle, $SW_RESTORE)
        [void][VdInputApi]::SetForegroundWindow($handle)
        Start-Sleep -Milliseconds $FOCUS_SETTLE_MS
        # Windows may refuse the foreground change (another process owns the
        # foreground lock). Report the failure instead of claiming a focus that
        # did not happen: the next keystroke would land in the wrong window.
        if ([long][VdInputApi]::GetForegroundWindow() -ne [long]$handle) {
          Send-Failure ('cannot focus window: ' + $title)
        }
      }
      Send-Result @{ ok = $true; action = 'focus'; hwnd = [long]$handle; title = $title }
    }
    default { Send-Failure ('unsupported action: ' + $Action) }
  }
} catch {
  Send-Result @{ ok = $false; error = ('input failed: ' + $_.Exception.Message) }
  exit 1
}
