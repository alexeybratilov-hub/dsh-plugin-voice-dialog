# uia.ps1 - UI Automation in, one line of JSON out.
#
# One window (by title substring or by hwnd) becomes a flat list of elements the
# assistant is allowed to see; -List warns nothing about content and returns just
# the open windows. The script reads nothing by itself: it walks the control tree
# of one window and reports role, name, rectangle and the patterns that are
# available. Pixels are not touched here at all.
#
# ASCII only on purpose: this file is started as
#   powershell -NoProfile -ExecutionPolicy Bypass -File lib\pc\uia.ps1 ...
# and must not depend on the console code page or on a BOM. Cyrillic titles come
# back as data (UTF-8 on stdout).
#
# Output, one compact line:
#   { "ok": true,
#     "window": { "hwnd": 123, "title": "...", "rect": { "x": 0, "y": 0, "w": 1200, "h": 800 } },
#     "nodes": [ { "id": "1.2", "role": "Button", "name": "OK", "enabled": true,
#                  "offscreen": false, "rect": {...}, "patterns": ["Invoke"],
#                  "value": "", "password": false } ] }
#   { "ok": true, "windows": [ { "hwnd": 123, "title": "...", "rect": {...} } ] }   (-List)
# Failure, exit code 2:
#   { "ok": false, "error": "..." }   blocked window -> "blocked window"
#
# Rules that are not convenience:
#   - a window whose title matches the block list is never returned, not even its
#     title: password managers, banks, payment systems, state services (see
#     lib/pc/blocked.txt, mirrored by lib/pc/blocklist.js - a .ps1 cannot import a
#     JS module, so it reads that file: -BlockFile <path>, otherwise the copy next
#     to this script; neither exists -> refusal, never "the list is empty");
#   - only enabled elements that are not off screen are reported: an assistant
#     that "clicks" a hidden button is lying to the person;
#   - at most -MaxNodes elements and no deeper than -Depth levels: the dump is
#     meant for a language model, not for a screenshot of the tree.
param(
  [string]$Window = '',
  [long]$Hwnd = 0,
  [int]$MaxNodes = 100,
  [int]$Depth = 2,
  [string]$BlockFile = '',
  [switch]$List
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# ---------------------------------------------------------------- block list
# One table on disk, `lib/pc/blocked.txt`: one case-insensitive substring per
# line, '#' starts a comment, Cyrillic is written as \uXXXX escapes so the file
# stays ASCII. The same reader lives in screenshot.ps1, ocr.ps1 and input.ps1: a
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

# -BlockFile wins; otherwise the copy next to this script. A file that was asked
# for but does not exist is not replaced by the default one, and a missing table
# is a refusal: a security file that vanished must not open the window.
function Initialize-Blocklist([string]$Requested) {
  $path = $Requested
  if ($path -eq '') { $path = Join-Path $PSScriptRoot 'blocked.txt' }
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    Send-Failure ('block list not found: ' + $path)
  }
  $script:blockedTerms = @(Read-BlockTerms $path)
  # A table with no terms protects nothing, and "no terms" must not be read as
  # "every window is allowed" - the same rule as input.ps1.
  if (@($script:blockedTerms).Count -eq 0) {
    Send-Failure ('block list is empty: ' + $path)
  }
  # The list may be extended from the environment (comma separated); that is the
  # only way a test forbids a real window without touching the table on disk.
  $extra = [string]$env:VOICE_PC_BLOCKLIST
  if ($extra.Trim() -ne '') {
    foreach ($part in $extra.Split(',')) {
      $term = $part.Trim()
      if ($term -ne '') { $script:blockedTerms += $term }
    }
  }
}

function Test-BlockedWindow([string]$Title) {
  if ($null -eq $Title -or $Title.Trim() -eq '') { return $false }
  foreach ($term in $script:blockedTerms) {
    if ($Title.IndexOf($term, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  return $false
}

function Send-Result([System.Collections.IDictionary]$Value) {
  [Console]::Out.WriteLine(($Value | ConvertTo-Json -Compress -Depth 6))
}

function Send-Failure([string]$Message) {
  Send-Result @{ ok = $false; error = $Message }
  exit 2
}

# Rectangle as the four numbers the rest of the plugin speaks: pixels on screen.
function Get-Rect($Rect) {
  return [ordered]@{
    x = [int][math]::Round($Rect.X)
    y = [int][math]::Round($Rect.Y)
    w = [int][math]::Round($Rect.Width)
    h = [int][math]::Round($Rect.Height)
  }
}

# Window style reader: the only deterministic answer for a password field that a
# legacy MSAA provider hides behind IsPassword = false. GWL_STYLE = -16,
# ES_PASSWORD = 0x0020.
$nativeSource = @'
using System;
using System.Runtime.InteropServices;

public static class VdWindowStyle {
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int index);
}
'@

function Get-Text([string]$Value, [int]$Limit) {
  if ($null -eq $Value) { return '' }
  if ($Value.Length -le $Limit) { return $Value }
  return $Value.Substring(0, $Limit)
}

# One element as a JSON-ready record. Returns $null when the element died
# between the walk step and the read (a tree can change while it is walked).
function Get-NodeRecord($Element, [string]$Id) {
  try {
    $current = $Element.Current
    $name = ''
    $role = ''
    $enabled = $false
    $offscreen = $true
    $password = $false
    $rect = [ordered]@{ x = 0; y = 0; w = 0; h = 0 }
    try { $enabled = [bool]$current.IsEnabled } catch { $enabled = $false }
    try { $offscreen = [bool]$current.IsOffscreen } catch { $offscreen = $true }
    try { $name = Get-Text ([string]$current.Name) 200 } catch { $name = '' }
    try { $role = ([string]$current.ControlType.ProgrammaticName) -replace '^ControlType\.', '' } catch { $role = '' }
    try { $password = [bool]$current.IsPassword } catch { $password = $false }
    try { $rect = Get-Rect $current.BoundingRectangle } catch { }
    # A legacy MSAA provider (WinForms, many old controls) reports
    # IsPassword = false and puts the typed value into Name. The window style is
    # the deterministic answer that does not depend on which provider answered:
    # ES_PASSWORD (0x0020) is set exactly on password fields.
    if (-not $password) {
      try {
        $nativeHandle = [long]$current.NativeWindowHandle
        if ($nativeHandle -ne 0) {
          $style = [VdWindowStyle]::GetWindowLong([IntPtr]$nativeHandle, -16)
          if (($style -band 0x0020) -ne 0) { $password = $true }
        }
      } catch { }
    }
    # The name of a password element is not reported either: with legacy
    # providers it can hold the value itself, and a dump ends up in the journal.
    if ($password) { $name = '' }

    $patterns = New-Object System.Collections.ArrayList
    $value = ''
    foreach ($pair in @(
      @('Invoke', [System.Windows.Automation.InvokePattern]::Pattern),
      @('Value', [System.Windows.Automation.ValuePattern]::Pattern),
      @('Toggle', [System.Windows.Automation.TogglePattern]::Pattern),
      @('SelectionItem', [System.Windows.Automation.SelectionItemPattern]::Pattern)
    )) {
      $patternObject = $null
      try {
        if (-not $Element.TryGetCurrentPattern($pair[1], [ref]$patternObject)) { continue }
      } catch { continue }
      [void]$patterns.Add($pair[0])
      # A password field never gives its content away: not to the journal, not to
      # the model, not to the person reading the log afterwards.
      if ($pair[0] -eq 'Value' -and -not $password) {
        try { $value = Get-Text ([string]$patternObject.Current.Value) 200 } catch { $value = '' }
      }
    }

    return [ordered]@{
      id = $Id
      role = $role
      name = $name
      enabled = $enabled
      offscreen = $offscreen
      rect = $rect
      patterns = @($patterns.ToArray())
      value = $value
      password = $password
    }
  } catch {
    return $null
  }
}

# Depth-limited walk of the control view: the raw view is full of invisible
# plumbing, the control view is what a person actually sees.
$script:collected = New-Object System.Collections.ArrayList
function Add-Children($Element, [string]$Path, [int]$Level) {
  if ($Level -gt $script:depthLimit) { return }
  if ($script:collected.Count -ge $script:nodeLimit) { return }
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $child = $null
  try { $child = $walker.GetFirstChild($Element) } catch { return }
  $index = 0
  while ($null -ne $child) {
    $index++
    # Path ids start at the window: "1", "1.2", "1.2.3" - the same shape the dump
    # documentation promises.
    if ($Path -eq '') { $childPath = "$index" } else { $childPath = "$Path.$index" }
    $record = Get-NodeRecord $child $childPath
    if ($null -ne $record) {
      if ($record.enabled -and -not $record.offscreen) {
        [void]$script:collected.Add($record)
        if ($script:collected.Count -ge $script:nodeLimit) { return }
      }
      Add-Children $child $childPath ($Level + 1)
    }
    try { $child = $walker.GetNextSibling($child) } catch { return }
    if ($script:collected.Count -ge $script:nodeLimit) { return }
  }
}

try {
  Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
  # Compiled once, before the tree is walked: the record function needs the type.
  if (-not ('VdWindowStyle' -as [type])) {
    Add-Type -TypeDefinition $nativeSource -Language CSharp | Out-Null
  }
  Initialize-Blocklist $BlockFile

  if ($MaxNodes -le 0) { $MaxNodes = 100 }
  if ($Depth -lt 1) { $Depth = 1 }
  if ($Depth -gt 10) { $Depth = 10 }
  $script:nodeLimit = $MaxNodes
  $script:depthLimit = $Depth

  $root = [System.Windows.Automation.AutomationElement]::RootElement
  $children = $root.FindAll(
    [System.Windows.Automation.TreeScope]::Children,
    [System.Windows.Automation.Condition]::TrueCondition
  )

  if ($List) {
    $windows = New-Object System.Collections.ArrayList
    foreach ($element in $children) {
      try {
        $current = $element.Current
        $title = [string]$current.Name
        if ($title.Trim() -eq '') { continue }
        if (Test-BlockedWindow $title) { continue }
        [void]$windows.Add([ordered]@{
          hwnd = [long]$current.NativeWindowHandle
          title = $title
          rect = Get-Rect $current.BoundingRectangle
        })
      } catch { continue }
    }
    Send-Result @{ ok = $true; windows = @($windows.ToArray()) }
    exit 0
  }

  # One window: by handle when the caller already knows it, otherwise the first
  # visible window whose title contains the substring.
  #
  # The element is kept in $targetElement, never in $window: PowerShell variable
  # names are case-insensitive, so $window would overwrite the -Window parameter.
  $targetElement = $null
  if ($Hwnd -ne 0) {
    try { $targetElement = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$Hwnd) } catch { $targetElement = $null }
    if ($null -eq $targetElement) { Send-Failure ('window handle is not available: ' + $Hwnd) }
  } else {
    if ($Window -eq '') { Send-Failure 'either -Window or -Hwnd is required' }
    foreach ($element in $children) {
      try {
        $title = [string]$element.Current.Name
        if ($title.IndexOf($Window, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $targetElement = $element; break }
      } catch { continue }
    }
    if ($null -eq $targetElement) { Send-Failure ('window not found: ' + $Window) }
  }

  $title = ''
  $handle = 0
  $rect = [ordered]@{ x = 0; y = 0; w = 0; h = 0 }
  try {
    $title = [string]$targetElement.Current.Name
    $handle = [long]$targetElement.Current.NativeWindowHandle
    $rect = Get-Rect $targetElement.Current.BoundingRectangle
  } catch { Send-Failure 'window disappeared while it was being read' }

  # The block list applies to the window that was actually found, not to the
  # substring the caller asked for: "Bank" may be a substring of nothing, while
  # the found window is a password manager.
  if (Test-BlockedWindow $title) { Send-Failure 'blocked window' }

  Add-Children $targetElement '' 1

  Send-Result @{
    ok = $true
    window = [ordered]@{ hwnd = $handle; title = $title; rect = $rect }
    nodes = @($script:collected.ToArray())
  }
  exit 0
} catch {
  Send-Failure ('uia failed: ' + $_.Exception.Message)
}
