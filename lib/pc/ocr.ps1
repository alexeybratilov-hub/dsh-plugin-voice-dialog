# ocr.ps1 - Windows OCR over a PNG (or over a fresh screenshot of a window) and
# one line of JSON on stdout.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File lib\pc\ocr.ps1 -Window "Notepad"
#   powershell -NoProfile -ExecutionPolicy Bypass -File lib\pc\ocr.ps1 -Image "C:\shot.png"
#
# Output, one compact line:
#   { "ok": true, "language": "ru", "masked": 0, "masking": "uia",
#     "lines": [ { "text": "...", "rect": { "x": 0, "y": 0, "w": 100, "h": 14 } } ],
#     "text": "..." }
# Failure, exit code 2:
#   { "ok": false, "error": "..." }   blocked window -> "blocked window"
#
# ASCII only on purpose: this file is started through Windows PowerShell 5.1 and
# must not depend on the console code page or on a BOM. Cyrillic that comes out of
# OCR is data (UTF-8 on stdout); Cyrillic inside patterns is written as \uXXXX
# escapes, which both .NET regex and this file's ASCII rule accept.
#
# Two rules that are not convenience:
#   - a window from the block list is never read: the screenshot is deleted and
#     the answer is "blocked window" (see lib/pc/blocked.txt, mirrored by
#     lib/pc/blocklist.js - this script reads that file);
#   - password fields never reach the model. Their places are taken from the UIA
#     dump of the same window (IsPassword) and every OCR line that intersects such
#     a box is replaced by "***"; when UIA is not available the text heuristic
#     hides everything after the ":"/"=" of a line that mentions a password label
#     anywhere. The answer names what actually protected the text ("masking":
#     "uia" | "heuristic" | "none"), and "none" is the honest "nothing was masked"
#     the caller has to pass on to the model.
#
# The image is a working copy, not a result: when this script took the screenshot
# itself, the PNG is deleted before the answer is printed. A picture worth keeping
# is made by screenshot.ps1 (pc_screenshot), not here.
param(
  [string]$Image = '',
  [string]$Window = '',
  [string]$Language = 'ru',
  [string]$OutDir = '',
  [string]$BlockFile = '',
  [int]$MaxChars = 4000
)

$ErrorActionPreference = 'Stop'
try {
  [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
  $OutputEncoding = [System.Text.Encoding]::UTF8
} catch { }

$script:mask = '***'

# A password label anywhere in a line hides everything after the first ":" or
# "=" of that line: "Password: hunter2" and "Login: x PIN: 12345" both lose the
# secret. "\u043f\u0430\u0440\u043e\u043b\u044c" is "parol" (password),
# "\u043a\u043e\u0434 \u0434\u043e\u0441\u0442\u0443\u043f\u0430" is
# "kod dostupa" (access code), "\u043e\u0434\u043d\u043e\u0440\u0430\u0437\u043e\u0432\u044b\u0439
# \u043a\u043e\u0434" is "one-time code".
$script:passwordLabel = '(?i)(?:\u043f\u0430\u0440\u043e\u043b\u044c|password|passcode|\bpin\b|\u043a\u043e\u0434 \u0434\u043e\u0441\u0442\u0443\u043f\u0430|2fa|\u043e\u0434\u043d\u043e\u0440\u0430\u0437\u043e\u0432\u044b\u0439 \u043a\u043e\u0434)'

# ---------------------------------------------------------------- block list
# One table on disk, `lib/pc/blocked.txt`: one case-insensitive substring per
# line, '#' starts a comment, Cyrillic is written as \uXXXX escapes so the file
# stays ASCII. The same reader lives in screenshot.ps1, uia.ps1 and input.ps1.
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
# refusal: a security file that vanished must not open the screen.
function Initialize-Blocklist([string]$Requested) {
  $path = $Requested
  if ($path -eq '') { $path = Join-Path $PSScriptRoot 'blocked.txt' }
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
    Send-Failure ('block list not found: ' + $path)
  }
  # A table with no terms protects nothing: "no terms" is a refusal, never "every
  # window is allowed". Same rule as input.ps1.
  if (@(Read-BlockTerms $path).Count -eq 0) {
    Send-Failure ('block list is empty: ' + $path)
  }
  $script:blockPath = $path
  $script:blockedTerms = @(Read-BlockTerms $path)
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

# Child plugin script: every .ps1 under lib\pc is started the same way, as its
# own process, and answers with one JSON line.
function Invoke-PluginScript([string]$Name, [string[]]$Arguments) {
  $scriptPath = Join-Path $PSScriptRoot $Name
  $lines = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $scriptPath @Arguments 2>$null
  $text = ($lines | Out-String).Trim()
  if ($text -eq '') { return $null }
  try { return ($text | ConvertFrom-Json) } catch { return $null }
}

# Two rectangles overlap: the OCR line lies over the password box. Rects are in
# the same coordinate space (physical pixels) because this process is DPI aware.
function Test-Overlap([int]$Left, [int]$Top, [int]$Width, [int]$Height, $Box, [int]$Margin) {
  $right = $Left + $Width
  $bottom = $Top + $Height
  $boxLeft = $Box.x - $Margin
  $boxTop = $Box.y - $Margin
  $boxRight = $Box.x + $Box.w + $Margin
  $boxBottom = $Box.y + $Box.h + $Margin
  if ($right -le $boxLeft -or $Left -ge $boxRight) { return $false }
  if ($bottom -le $boxTop -or $Top -ge $boxBottom) { return $false }
  return $true
}

# Password boxes of the window in screen coordinates, as UIA reports them, plus
# whether UIA answered at all: `ok = false` with an empty list means "UIA did not
# help" (the text heuristic is all we have), while `ok = true` with an empty list
# means "the window has no password fields".
function Get-PasswordBoxes([string]$Title) {
  if ($Title -eq '') { return @{ ok = $false; boxes = @() } }
  $arguments = @('-Window', $Title, '-MaxNodes', '400', '-Depth', '6')
  # The child script must judge the same table this one did: an explicitly given
  # block file is passed down instead of letting uia.ps1 fall back to its own.
  if ($script:blockPath -ne '') { $arguments += @('-BlockFile', $script:blockPath) }
  $dump = Invoke-PluginScript 'uia.ps1' $arguments
  if ($null -eq $dump -or $dump.ok -ne $true) { return @{ ok = $false; boxes = @() } }
  $originX = 0
  $originY = 0
  if ($null -ne $dump.window -and $null -ne $dump.window.rect) {
    $originX = [int]$dump.window.rect.x
    $originY = [int]$dump.window.rect.y
  }
  $boxes = @()
  foreach ($node in $dump.nodes) {
    if ($node.password -ne $true) { continue }
    $boxes += [ordered]@{
      x = [int]$node.rect.x - $originX
      y = [int]$node.rect.y - $originY
      w = [int]$node.rect.w
      h = [int]$node.rect.h
    }
  }
  return @{ ok = $true; boxes = $boxes }
}

# ---------------------------------------------------------------- WinRT plumbing
# PowerShell 5.1 can call WinRT only through the AsTask extension: an
# IAsyncOperation<T> is turned into a .NET Task<T> and awaited.
function Initialize-WinRt {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $script:asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  if ($null -eq $script:asTaskGeneric) { throw 'AsTask for IAsyncOperation is not available' }
  [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.IRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
  [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime] | Out-Null
}

function Await($Operation, $ResultType) {
  $asTask = $script:asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($Operation))
  try { [void]$netTask.Wait(-1) } catch { throw $_.Exception.InnerException }
  return $netTask.Result
}

# Language tags to try, in order: the requested one, then the documented
# fallback. 'ru' means ru-RU, 'en' means en-US.
function Get-LanguageTags([string]$Wanted) {
  $tag = $Wanted.Trim().ToLower()
  if ($tag -eq 'en' -or $tag -eq 'en-us') { return @('en-US', 'en') }
  if ($tag -eq 'ru' -or $tag -eq 'ru-ru') { return @('ru-RU', 'en-US', 'en') }
  if ($tag -eq '') { return @('ru-RU', 'en-US') }
  return @($Wanted.Trim(), 'en-US')
}

function Get-OcrEngine([string]$Wanted) {
  foreach ($tag in (Get-LanguageTags $Wanted)) {
    try {
      $language = New-Object Windows.Globalization.Language $tag
      $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
      if ($null -ne $engine) { return @{ engine = $engine; language = $tag } }
    } catch { continue }
  }
  try {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
    if ($null -ne $engine) {
      $tag = ''
      try { $tag = [string]$engine.RecognizerLanguage.LanguageTag } catch { $tag = '' }
      return @{ engine = $engine; language = $tag }
    }
  } catch { }
  return $null
}

function Read-OcrLines($Result) {
  $lines = @()
  foreach ($line in $Result.Lines) {
    $minX = [double]::MaxValue
    $minY = [double]::MaxValue
    $maxX = [double]::MinValue
    $maxY = [double]::MinValue
    foreach ($word in $line.Words) {
      $rect = $word.BoundingRect
      if ($rect.X -lt $minX) { $minX = $rect.X }
      if ($rect.Y -lt $minY) { $minY = $rect.Y }
      if (($rect.X + $rect.Width) -gt $maxX) { $maxX = $rect.X + $rect.Width }
      if (($rect.Y + $rect.Height) -gt $maxY) { $maxY = $rect.Y + $rect.Height }
    }
    if ($minX -eq [double]::MaxValue) { continue }
    $lines += [ordered]@{
      text = [string]$line.Text
      rect = [ordered]@{
        x = [int][math]::Round($minX)
        y = [int][math]::Round($minY)
        w = [int][math]::Round($maxX - $minX)
        h = [int][math]::Round($maxY - $minY)
      }
    }
  }
  return $lines
}

# Mask one line: a password label in it means everything after the first ":" or
# "=" does not leave this process. A line with a label and no separator is hidden
# as a whole - guessing which word is the value would be worse than hiding all.
function Get-MaskedText([string]$Text) {
  $match = [regex]::Match($Text, $script:passwordLabel)
  if (-not $match.Success) { return $Text }
  $after = $Text.Substring($match.Index + $match.Length)
  $separator = $after.IndexOfAny([char[]]@(':', '='))
  if ($separator -lt 0) { return $script:mask }
  return $Text.Substring(0, $match.Index + $match.Length + $separator + 1) + ' ' + $script:mask
}

# ---------------------------------------------------------------- main
$created = $null
try {
  Initialize-Blocklist $BlockFile
  if ($Image -eq '' -and $Window -eq '') { Send-Failure 'either -Image or -Window is required' }
  if ($MaxChars -le 0) { $MaxChars = 4000 }
  if ($OutDir -eq '') { $OutDir = Join-Path $env:USERPROFILE '.dsh\voice-shots' }

  # UIA rectangles are physical pixels only when the process says it is DPI
  # aware; otherwise Windows scales them and every mask would miss its box.
  if (-not ('VdOcrDpi' -as [type])) {
    Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class VdOcrDpi {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
'@
  }
  [void][VdOcrDpi]::SetProcessDPIAware()

  $imagePath = $Image
  $title = ''
  if ($imagePath -eq '') {
    if (Test-BlockedWindow $Window) { Send-Failure 'blocked window' }
    $arguments = @('-Window', $Window, '-OutDir', $OutDir)
    if ($script:blockPath -ne '') { $arguments += @('-BlockFile', $script:blockPath) }
    $shot = Invoke-PluginScript 'screenshot.ps1' $arguments
    if ($null -eq $shot) { Send-Failure ('screenshot returned nothing for window: ' + $Window) }
    if ($shot.error -ne $null) { Send-Failure ('screenshot failed: ' + [string]$shot.error) }
    $imagePath = [string]$shot.path
    $title = [string]$shot.window
    $created = $imagePath
    # The window that was actually captured is the one the block list must judge.
    if (Test-BlockedWindow $title) { Send-Failure 'blocked window' }
  }
  if (-not (Test-Path -LiteralPath $imagePath)) { Send-Failure ('image not found: ' + $imagePath) }
  $imagePath = (Resolve-Path -LiteralPath $imagePath).Path

  Initialize-WinRt
  $chosen = Get-OcrEngine $Language
  if ($null -eq $chosen) { Send-Failure ('OCR is not available for language: ' + $Language) }

  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($imagePath)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  $recognized = Await ($chosen.engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  try { $stream.Dispose() } catch { }

  $lines = Read-OcrLines $recognized
  $uia = Get-PasswordBoxes $title
  $boxes = $uia.boxes

  $masked = 0
  $byHeuristic = 0
  $kept = @()
  foreach ($line in $lines) {
    $text = [string]$line.text
    $hidden = $false
    foreach ($box in $boxes) {
      if (Test-Overlap $line.rect.x $line.rect.y $line.rect.w $line.rect.h $box 4) { $hidden = $true; break }
    }
    if ($hidden) {
      $masked++
      $kept += [ordered]@{ text = $script:mask; rect = $line.rect }
      continue
    }
    $safe = Get-MaskedText $text
    if ($safe -ne $text) { $masked++; $byHeuristic++ }
    $kept += [ordered]@{ text = $safe; rect = $line.rect }
  }

  # What actually protected the text. UIA rectangles are authoritative when the
  # dump arrived (even with zero boxes: "no password fields" is an answer); the
  # text heuristic is a fallback and says so; "none" is the honest "nothing was
  # masked", and the caller warns the model about it.
  $masking = 'none'
  if ($uia.ok) { $masking = 'uia' }
  elseif ($byHeuristic -gt 0) { $masking = 'heuristic' }

  $text = ($kept | ForEach-Object { [string]$_.text }) -join "`n"
  if ($text.Length -gt $MaxChars) {
    $dropped = $text.Length - $MaxChars
    $text = $text.Substring(0, $MaxChars) + "`n... [text truncated: " + $dropped + " chars more]"
  }

  # Report the language the way it was asked for when the engine agrees about the
  # primary subtag: "ru" in, "ru-RU" engine -> "ru". A fallback is reported as it
  # really is ("en-US"), because a silent language switch would look like OCR
  # reading nonsense.
  $reported = [string]$chosen.language
  $wantPrimary = ($Language.Trim().ToLower() -split '-')[0]
  $gotPrimary = ($reported.ToLower() -split '-')[0]
  if ($wantPrimary -ne '' -and $wantPrimary -eq $gotPrimary) { $reported = $wantPrimary }

  Send-Result @{
    ok = $true
    language = $reported
    masked = $masked
    masking = $masking
    lines = @($kept)
    text = $text
  }
  exit 0
} catch {
  Send-Failure ('ocr failed: ' + $_.Exception.Message)
} finally {
  # A screenshot taken for OCR is a working copy: it has done its job and must
  # not stay on disk (the plugin's own screenshots are a different, explicit act).
  if ($null -ne $created -and $created -ne '') {
    try { Remove-Item -LiteralPath $created -Force -ErrorAction SilentlyContinue } catch { }
  }
}
