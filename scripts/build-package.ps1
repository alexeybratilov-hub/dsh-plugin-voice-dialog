# Собирает распространяемый пакет плагина: код, документацию и скрипты
# установки без моделей и без venv.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts/build-package.ps1
#
# Результат: dist/dsh-plugin-voice-dialog-<версия>.tgz — архив в формате npm,
# из которого модели ставятся скриптами setup-models.ps1 и setup.ps1.
#
# Состав берётся из поля files манифеста и разворачивается только внутри
# указанных путей: обход всего дерева плагина запрещён, поэтому тесты, модели,
# .venv, dist и node_modules не могут попасть в пакет случайно. Рабочая копия
# плагина не меняется: имя пакета для публикации подставляется только внутри
# архива. Архив детерминирован: файлы сортируются, время правки фиксируется,
# package.json пишется в UTF-8 без BOM.

param(
  [string]$OutDir = ''
)

$ErrorActionPreference = 'Stop'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root = (Resolve-Path (Join-Path $Here '..')).Path
if ($OutDir -eq '') { $OutDir = Join-Path $Root 'dist' }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$publishName = 'dsh-plugin-voice-dialog'
# Фиксированное время правки: одинаковые байты архива при каждом прогоне.
$FixedTime = New-Object DateTime(2000, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)
$FixedEpoch = ([DateTimeOffset]$FixedTime).ToUnixTimeSeconds()
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$CountLimit = 500

# Запрещённые к поставке пути и типы файлов. Проверяются по относительному
# пути с разделителями '/' на любом уровне вложенности.
$ExclusionRules = @(
  @{ Pattern = '(^|/)tests(/|$)';        Reason = 'тесты' },
  @{ Pattern = '(^|/)dist(/|$)';         Reason = 'сборка dist' },
  @{ Pattern = '(^|/)node_modules(/|$)'; Reason = 'зависимости' },
  @{ Pattern = '(^|/)__pycache__(/|$)';  Reason = 'кэш Python' },
  @{ Pattern = '(^|/)\.venv(/|$)';       Reason = 'виртуальное окружение' },
  @{ Pattern = '(^|/)models(/|$)';       Reason = 'веса моделей' },
  @{ Pattern = '(^|/)tmp(/|$)';          Reason = 'временные файлы движка' },
  @{ Pattern = '(^|/)_disabled(/|$)';    Reason = 'отключённые движки' },
  @{ Pattern = '\.onnx$';           Reason = 'веса моделей' },
  @{ Pattern = '\.pt$';             Reason = 'веса моделей' },
  @{ Pattern = '\.pth$';            Reason = 'веса моделей' },
  @{ Pattern = '\.log$';            Reason = 'журналы' }
)

# Модули, без которых пакет нерабочий: молча теряться не должны.
$RequiredModules = @(
  'lib\approvals.js',
  'lib\voice-decision.js',
  'lib\audio.js',
  'lib\guard.js'
)

# UTF-8 без BOM: Get-Content -Raw читает файл как ANSI и портит кириллицу.
$manifest = [IO.File]::ReadAllText((Join-Path $Root 'package.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json
$version = $manifest.version
if (-not $version) { throw 'в package.json нет поля version' }
if (-not $manifest.files) { throw 'в package.json нет поля files' }

$stage = Join-Path ([IO.Path]::GetTempPath()) ("vd-package-" + [guid]::NewGuid().ToString('N'))
$packageDir = Join-Path $stage 'package'
New-Item -ItemType Directory -Force -Path $packageDir | Out-Null

$Included = New-Object System.Collections.Generic.List[string]
$IncludedSet = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
$CoveredDirs = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
$Skipped = New-Object System.Collections.Generic.List[object]
$SkippedSet = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
$AuditDirs = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)

function Resolve-RelativePath([string]$Full) {
  $prefix = $Root + [IO.Path]::DirectorySeparatorChar
  if (-not $Full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw ("путь вне плагина: {0}" -f $Full)
  }
  return $Full.Substring($Root.Length).TrimStart('\')
}

function Get-ExclusionReason([string]$Relative) {
  $normalized = $Relative -replace '\\', '/'
  foreach ($rule in $ExclusionRules) {
    if ($normalized -match $rule.Pattern) { return $rule.Reason }
  }
  return ''
}

function Add-Skipped([string]$Relative, [string]$Reason) {
  if ($SkippedSet.Add($Relative)) {
    $Skipped.Add([pscustomobject]@{ Path = $Relative; Reason = $Reason })
  }
}

function Add-IncludedFile([string]$Full) {
  $relative = Resolve-RelativePath $Full
  $reason = Get-ExclusionReason $relative
  if ($reason -ne '') { Add-Skipped $relative $reason; return }
  if ($IncludedSet.Add($relative)) { $Included.Add($relative) }
}

function Add-CoveredAncestors([string]$Relative) {
  $dir = Split-Path -Parent $Relative
  while ($dir) {
    $CoveredDirs.Add($dir) | Out-Null
    $dir = Split-Path -Parent $dir
  }
}

# Рекурсивный обход только внутри указанного каталога; запрещённые каталоги
# отсекаются до входа в них.
function Add-Directory([string]$Full) {
  $pending = New-Object System.Collections.Generic.Stack[string]
  $pending.Push($Full)
  while ($pending.Count -gt 0) {
    $current = $pending.Pop()
    foreach ($file in Get-ChildItem -LiteralPath $current -File -Force -ErrorAction SilentlyContinue) {
      Add-IncludedFile $file.FullName
    }
    foreach ($sub in Get-ChildItem -LiteralPath $current -Directory -Force -ErrorAction SilentlyContinue) {
      $relative = Resolve-RelativePath $sub.FullName
      $reason = Get-ExclusionReason $relative
      if ($reason -ne '') { Add-Skipped $relative $reason }
      else { $pending.Push($sub.FullName) }
    }
  }
}

function Get-BoundedFileCount([string]$Full) {
  $count = @(Get-ChildItem -LiteralPath $Full -Recurse -File -Force -ErrorAction SilentlyContinue |
    Select-Object -First ($CountLimit + 1)).Count
  return $count
}

# Разворачиваем files: каждый шаблон живёт в своём каталоге, без поиска по
# всему дереву, поэтому lib\*.js не находит tests\*.js.
foreach ($entry in $manifest.files) {
  $entryPath = $entry -replace '/', '\'
  $parent = Split-Path -Parent $entryPath
  $auditDir = $parent
  while ($auditDir) {
    $AuditDirs.Add($auditDir) | Out-Null
    $auditDir = Split-Path -Parent $auditDir
  }
  if ($entry -match '\*') {
    if (-not $parent) { throw ("запись '{0}': нужен каталог, иначе поиск пойдёт по всему плагину" -f $entry) }
    $leaf = Split-Path -Leaf $entryPath
    $dirFull = Join-Path $Root $parent
    if (-not (Test-Path -LiteralPath $dirFull -PathType Container)) {
      Add-Skipped $parent ("нет каталога для записи '{0}'" -f $entry)
      continue
    }
    foreach ($file in Get-ChildItem -LiteralPath $dirFull -File -Force -Filter $leaf -ErrorAction SilentlyContinue) {
      Add-IncludedFile $file.FullName
    }
    continue
  }
  $full = Join-Path $Root $entryPath
  if (Test-Path -LiteralPath $full -PathType Container) {
    $CoveredDirs.Add($entryPath) | Out-Null
    Add-Directory $full
  } elseif (Test-Path -LiteralPath $full -PathType Leaf) {
    Add-IncludedFile $full
  } else {
    Add-Skipped $entryPath ("нет такого пути (запись '{0}')" -f $entry)
  }
}

foreach ($relative in $Included) { Add-CoveredAncestors $relative }

# Аудит исключений: каталоги, перечисленные в files, просматриваются без
# рекурсии вглубь; всё, что не попало в пакет, показывается в сводке.
$AuditDirs.Add('') | Out-Null
foreach ($auditDir in $AuditDirs) {
  $auditFull = if ($auditDir -eq '') { $Root } else { Join-Path $Root $auditDir }
  if (-not (Test-Path -LiteralPath $auditFull -PathType Container)) { continue }
  foreach ($child in Get-ChildItem -LiteralPath $auditFull -Force -ErrorAction SilentlyContinue) {
    $relative = Resolve-RelativePath $child.FullName
    if ($child.PSIsContainer) {
      if ($CoveredDirs.Contains($relative)) { continue }
      $reason = Get-ExclusionReason $relative
      if ($reason -eq '') { $reason = 'вне поля files' }
      $count = Get-BoundedFileCount $child.FullName
      Add-Skipped $relative ("{0}; файлов: {1}" -f $reason, $(if ($count -gt $CountLimit) { "$CountLimit+" } else { $count }))
    } elseif (-not $IncludedSet.Contains($relative)) {
      $reason = Get-ExclusionReason $relative
      if ($reason -eq '') { $reason = 'вне поля files' }
      Add-Skipped $relative $reason
    }
  }
}

# Детерминированный порядок: сортировка по ординалу, не по культуре.
$packageFiles = [string[]]$Included.ToArray()
[Array]::Sort($packageFiles, [StringComparer]::Ordinal)

function Get-TarEntryPath([string]$Relative) {
  return 'package/' + ($Relative -replace '\\', '/')
}

$archive = Join-Path $OutDir ("{0}-{1}.tgz" -f $publishName, $version)
$warnings = New-Object System.Collections.Generic.List[string]

try {
  foreach ($relative in $packageFiles) {
    $target = Join-Path $packageDir $relative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $target) | Out-Null
    Copy-Item -LiteralPath (Join-Path $Root $relative) $target -Force
  }

  # package.json для архива: имя для публикации, без private, версия исходника.
  $shippedPath = Join-Path $packageDir 'package.json'
  if (-not (Test-Path -LiteralPath $shippedPath)) {
    throw 'package.json не попал в список files — без него пакет не установится'
  }
  $shipped = [IO.File]::ReadAllText($shippedPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
  $shipped.name = $publishName
  if ($shipped.version -ne $version) { throw ("версия в архиве '{0}' не совпадает с исходной '{1}'" -f $shipped.version, $version) }
  $shipped.PSObject.Properties.Remove('private')
  $shippedJson = $shipped | ConvertTo-Json -Depth 20
  # ConvertTo-Json в PS 5.1 экранирует не-ASCII как \uXXXX: возвращаем читаемый текст.
  $shippedJson = [regex]::Replace($shippedJson, '\\u([0-9a-fA-F]{4})',
    [System.Text.RegularExpressions.MatchEvaluator]{
      param($match)
      [string][char][Convert]::ToInt32($match.Groups[1].Value, 16)
    })
  [IO.File]::WriteAllText($shippedPath, $shippedJson + [Environment]::NewLine, $Utf8NoBom)

  foreach ($module in $RequiredModules) {
    if (-not (Test-Path -LiteralPath (Join-Path $packageDir $module))) {
      $warnings.Add(("нет {0} — добавьте путь в files или восстановите файл" -f $module))
    }
  }

  # Одинаковое время правки у всех файлов → одинаковые байты архива.
  Get-ChildItem -LiteralPath $packageDir -Recurse -File -Force | ForEach-Object { $_.LastWriteTimeUtc = $FixedTime }

  if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }

  $tarEntries = New-Object System.Collections.Generic.List[string]
  foreach ($relative in $packageFiles) { $tarEntries.Add((Get-TarEntryPath $relative)) }
  $sortedEntries = [string[]]$tarEntries.ToArray()
  [Array]::Sort($sortedEntries, [StringComparer]::Ordinal)

  $tarArgs = @(
    '--format=ustar',
    '--options=gzip:!timestamp',
    ("--mtime=@{0}" -f $FixedEpoch),
    '-czf', $archive, '-C', $stage
  ) + $sortedEntries
  & tar.exe @tarArgs
  if ($LASTEXITCODE -ne 0) {
    # Старый bsdtar без gzip:!timestamp — собираем без опции, но предупреждаем
    # о потере побайтовой воспроизводимости архива.
    $warnings.Add('tar не поддерживает gzip:!timestamp — архив может отличаться побайтно')
    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
    $fallbackArgs = $tarArgs | Where-Object { $_ -ne '--options=gzip:!timestamp' }
    & tar.exe @fallbackArgs
    if ($LASTEXITCODE -ne 0) { throw 'не удалось собрать архив' }
  }
} finally {
  Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
}

$size = (Get-Item -LiteralPath $archive).Length
$hash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash

Write-Host ''
Write-Host ("Готово: {0}" -f $archive)
Write-Host ("Пакет: {0} {1}" -f $publishName, $version)
Write-Host ("Файлов: {0}, размер: {1:N1} КБ, sha256: {2}" -f $packageFiles.Count, ($size / 1KB), $hash)
Write-Host ''
Write-Host 'Состав пакета:'
foreach ($relative in $packageFiles) { Write-Host ("  {0}" -f $relative) }

$sortedSkipped = @($Skipped | Sort-Object -Property Path)
Write-Host ''
if ($sortedSkipped.Count -eq 0) {
  Write-Host 'Исключено по правилам: ничего не найдено'
} else {
  Write-Host 'Исключено по правилам и вне поля files (в архив не попадает):'
  foreach ($item in $sortedSkipped) {
    Write-Host ("  {0} — {1}" -f $item.Path, $item.Reason)
  }
}

Write-Host ''
foreach ($warning in $warnings) { Write-Warning $warning }
if ($warnings.Count -eq 0) { Write-Host 'Проверка модулей: approvals, voice-decision, audio, guard на месте' }

Write-Host ''
Write-Host 'Установка у получателя:'
Write-Host ("  dsh plugin add {0}   (или распаковать и подключить как bundle)" -f $archive)
Write-Host '  powershell -NoProfile -File scripts/setup-models.ps1'
Write-Host '  powershell -NoProfile -File engine/tts/setup.ps1'
Write-Host '  node scripts/doctor.mjs'
