# Core.Tools — правила AI-агента (ai_rules_1c), bsl-analyzer,
# mcp-bsl-platform-context и связки с USER-RULES.md.
# Перенос разделов «Установка правил AI-агента», «Установка bsl-analyzer»,
# «Установка mcp-bsl-platform-context» скрипта.

# Добавляет управляемый блок в USER-RULES.md (единственный файл правил,
# который установщик не перезаписывает). Идемпотентно: повтор заменяет блок.
function Add-CoreUserRulesBlock {
    param(
        [string]$ProjectRoot,
        [string]$MarkerBegin,
        [string]$MarkerEnd,
        [string]$BlockTemplate,
        [string]$PlaceholderValue
    )
    $path = Join-Path $ProjectRoot 'USER-RULES.md'
    if (-not (Test-Path -LiteralPath $path)) { return }
    $block = $MarkerBegin + "`r`n" + $BlockTemplate.Replace('{PLACEHOLDER}', $PlaceholderValue) + "`r`n" + $MarkerEnd + "`r`n"
    $content = [System.IO.File]::ReadAllText($path)
    $pattern = [regex]::Escape($MarkerBegin) + '[\s\S]*?' + [regex]::Escape($MarkerEnd)
    $m = [regex]::Match($content, $pattern)
    if ($m.Success) {
        $content = $content.Remove($m.Index, $m.Length)
    }
    $content = $content.TrimEnd("`r", "`n") + "`r`n`r`n" + $block
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($path, $content, $utf8NoBom)
}

# Правила AI-агента: обновление кэша ai_rules_1c через git (клон/fetch+reset),
# установка через install.ps1 init. Без git/сети/при skip — фолбэк на локальную
# копию установщика. Перенос раздела правил.
function Install-CoreRules {
    param(
        [string]$ProjectDir,
        [string]$RulesSource = 'https://github.com/comol/ai_rules_1c',
        [string]$RulesCacheDir = 'C:\1C_Bases\AI\tools\ai_rules_1c',
        [switch]$SkipRulesUpdate,
        [string]$Step = '10-rules'
    )
    Write-StepProgress -Step $Step -Detail 'Установка правил AI-агента через install.ps1'

    $installerCandidates = @(
        (Join-Path $PSScriptRoot 'ai_rules_1c\install.ps1'),
        'C:\1C_Bases\AI\1c-deploy_new\ai_rules_1c\install.ps1',
        'C:\1C_Bases\AI\1c-deploy\ai_rules_1c\install.ps1'
    )
    $absoluteInstallerPath = $null

    if (-not $SkipRulesUpdate) {
        if (Get-Command git -ErrorAction SilentlyContinue) {
            try {
                if (Test-Path -LiteralPath (Join-Path $RulesCacheDir '.git')) {
                    Write-Host "  Обновляю кэш правил до origin/main: $RulesCacheDir" -ForegroundColor DarkGray
                    git -C $RulesCacheDir fetch --depth 1 origin main 2>$null
                    if ($LASTEXITCODE -eq 0) {
                        git -C $RulesCacheDir reset --hard FETCH_HEAD 2>$null | Out-Null
                    }
                }
                else {
                    Write-Host "  Клонирую актуальные правила: $RulesSource -> $RulesCacheDir" -ForegroundColor DarkGray
                    New-Item -ItemType Directory -Path $RulesCacheDir -Force | Out-Null
                    git clone --depth 1 $RulesSource $RulesCacheDir 2>$null
                }
                if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath (Join-Path $RulesCacheDir 'install.ps1'))) {
                    $absoluteInstallerPath = Join-Path $RulesCacheDir 'install.ps1'
                    Write-Host "  Правила обновлены из $RulesSource" -ForegroundColor Green
                }
                else {
                    Write-Host "  Обновить кэш правил не удалось (git код $LASTEXITCODE) — использую локальную копию." -ForegroundColor Yellow
                }
            }
            catch {
                Write-Host "  Обновление кэша правил не удалось: $_" -ForegroundColor Yellow
                Write-Host '  Использую локальную копию правил.' -ForegroundColor Yellow
            }
        }
        else {
            Write-Host '  git не найден в PATH — использую локальную копию правил.' -ForegroundColor Yellow
        }
    }
    else {
        Write-Host '  skipRulesUpdate задан: ставлю локальный снимок правил без обновления.' -ForegroundColor DarkGray
    }

    if (-not $absoluteInstallerPath) {
        $absoluteInstallerPath = $installerCandidates |
            Where-Object { Test-Path -LiteralPath $_ } |
            Select-Object -First 1
    }

    if (-not $absoluteInstallerPath) {
        throw "install.ps1 не найден ни в кэше $RulesCacheDir, ни по одному из путей: $($installerCandidates -join '; ')"
    }
    Write-Host "  Источник установщика: $absoluteInstallerPath" -ForegroundColor Gray

    $projDir = [string]$ProjectDir
    & $absoluteInstallerPath -Command "init" -ProjectRoot $projDir -Tools kilocode -NonInteractive -AssumeYes

    if ($LASTEXITCODE -ne 0) {
        Write-Host "  WARNING: install.ps1 завершился с кодом $LASTEXITCODE" -ForegroundColor Yellow
        Write-BslLog "install.ps1 завершился с ошибкой (код $LASTEXITCODE)"
    }
    else {
        Write-Host '  Правила AI-агента установлены.' -ForegroundColor Green
        Write-BslLog 'Установлены правила AI-агента через install.ps1'
    }
}

# bsl-analyzer.toml в корне проекта (root = src/cf). Существующий не трогается.
function Set-CoreBslAnalyzerToml {
    param([string]$ProjectRoot, [string]$SourceRoot = 'src/cf')
    $tomlPath = Join-Path $ProjectRoot 'bsl-analyzer.toml'
    if (Test-Path -LiteralPath $tomlPath) { return }
    $text = "[source]`r`nroot = `"$SourceRoot`"`r`n"
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($tomlPath, $text, $utf8NoBom)
}

# Записи bsl-analyzer (workspace + reference) в .kilo/kilo.json.
# Workspace-запись получает --cache-dir (абсолютный путь) сразу после
# --source-dir: индекс workspace (резидентная база + граф) живет в проекте
# (build\bsl-analyzer-cache), явная база лоадером автоматически не подметается.
# Reference-запись cache-dir не получает — ее reference-search.db остается
# в системном каталоге, общий на машину.
function Set-CoreKiloBslAnalyzerMcp {
    param(
        [string]$ProjectRoot,
        [string]$AnalyzerExe,
        [string]$WorkspaceCacheDir = '',
        [string]$WorkspaceId = 'bsl-analyzer-workspace',
        [string]$ReferenceId = 'bsl-analyzer-reference'
    )
    $workspaceArgs = @('mcp', 'serve', '--profile', 'workspace', '--source-dir', $ProjectRoot)
    if ($WorkspaceCacheDir) { $workspaceArgs += @('--cache-dir', $WorkspaceCacheDir) }
    $entries = @(
        @{ Id = $WorkspaceId; Args = $workspaceArgs },
        @{ Id = $ReferenceId; Args = @('mcp', 'serve', '--profile', 'reference') }
    )
    foreach ($e in $entries) {
        Set-CoreKiloMcpEntry -ProjectRoot $ProjectRoot -ServerId $e.Id -TimeoutMs 60000 `
            -Command (@($AnalyzerExe) + $e.Args)
    }
}

# Каталог данных лоадера bsl-analyzer (crates/bsl-launcher/src/cache.rs:
# DATA_DIR_ENV = BSL_ANALYZER_HOME; по умолчанию %USERPROFILE%\.bsl-analyzer).
# Переменная используется и тестами (посев во временный каталог).
function Get-CoreBslDataDir {
    if ($env:BSL_ANALYZER_HOME) { return $env:BSL_ANALYZER_HOME }
    return Join-Path $env:USERPROFILE '.bsl-analyzer'
}

# Сверяет sha256 файла с записью в checksums.txt релиза. Формат sha256sum
# "<hash>  <имя ассета>" (поддержаны также "<hash> *<имя>" и "<имя>=<hash>").
function Test-CoreBslChecksum {
    param([string]$File, [string]$AssetName, [string]$ChecksumsPath)
    try {
        $actual = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    catch { return $false }
    $expected = ''
    foreach ($line in (Get-Content -LiteralPath $ChecksumsPath -ErrorAction SilentlyContinue)) {
        $t = $line.Trim()
        if (-not $t) { continue }
        $m = [regex]::Match($t, '^([0-9a-fA-F]{64})\s+\*?(.+)$')
        if ($m.Success -and $m.Groups[2].Value.Trim() -ieq $AssetName) {
            $expected = $m.Groups[1].Value.ToLowerInvariant(); break
        }
        $m = [regex]::Match($t, '^(.+)=([0-9a-fA-F]{64})$')
        if ($m.Success -and $m.Groups[1].Value.Trim() -ieq $AssetName) {
            $expected = $m.Groups[2].Value.ToLowerInvariant(); break
        }
    }
    if (-not $expected) { return $false }
    return ($actual -eq $expected)
}

# Ищет валидный офлайн-кэш bsl-analyzer: <CacheRoot>\<версия>\ со строго этой
# структурой (crates/bsl-launcher): launcher\bsl-analyzer.exe (лоадер),
# app\bsl-analyzer-app-windows-amd64.exe (приложение), checksums.txt.
# Кэш валиден только если ОБА бинарника на месте и их sha256 совпадают
# с записями checksums.txt (по именам ассетов bsl-analyzer-windows-amd64.exe
# и bsl-analyzer-app-windows-amd64.exe). RequestedVersion пинует версию,
# иначе берется максимальная. Не совпало / файла нет — кэш отсутствует ($null).
function Resolve-CoreBslCache {
    param(
        [string]$CacheRoot,
        [string]$RequestedVersion = ''
    )
    if (-not $CacheRoot -or -not (Test-Path -LiteralPath $CacheRoot -PathType Container)) { return $null }

    $candidates = @()
    if ($RequestedVersion) {
        $vNorm = $RequestedVersion.Trim().TrimStart('v', 'V')
        $dir = Join-Path $CacheRoot $vNorm
        if (Test-Path -LiteralPath $dir -PathType Container) { $candidates += $dir }
    }
    else {
        $candidates = Get-ChildItem -LiteralPath $CacheRoot -Directory -ErrorAction SilentlyContinue |
            ForEach-Object {
                $v = [version]'0.0'
                if ([version]::TryParse($_.Name.Trim().TrimStart('v', 'V'), [ref]$v)) {
                    [pscustomobject]@{ Dir = $_.FullName; Ver = $v }
                }
            } |
            Sort-Object Ver -Descending |
            ForEach-Object { $_.Dir }
    }

    foreach ($dir in $candidates) {
        $launcher = Join-Path $dir 'launcher\bsl-analyzer.exe'
        $app = Join-Path $dir 'app\bsl-analyzer-app-windows-amd64.exe'
        $checksums = Join-Path $dir 'checksums.txt'
        if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { continue }
        if (-not (Test-Path -LiteralPath $app -PathType Leaf)) { continue }
        if (-not (Test-Path -LiteralPath $checksums -PathType Leaf)) { continue }
        if (-not (Test-CoreBslChecksum -File $launcher -AssetName 'bsl-analyzer-windows-amd64.exe' -ChecksumsPath $checksums)) { continue }
        if (-not (Test-CoreBslChecksum -File $app -AssetName 'bsl-analyzer-app-windows-amd64.exe' -ChecksumsPath $checksums)) { continue }
        return [pscustomobject]@{
            Version     = (Split-Path $dir -Leaf).Trim().TrimStart('v', 'V')
            Root        = $dir
            LauncherExe = $launcher
            AppExe      = $app
        }
    }
    return $null
}

# Запускает лоадер bsl-analyzer с аргументами и таймаутом (без него вызов
# может уйти в сеть за бинарником и висеть вечно на прокси). Возвращает
# вывод (stdout+stderr), код выхода и признак таймаута.
function Invoke-CoreBslLoader {
    param(
        [string]$LoaderExe,
        [string[]]$Arguments = @(),
        [int]$TimeoutSec = 90
    )
    $outTmp = [System.IO.Path]::GetTempFileName()
    $errTmp = [System.IO.Path]::GetTempFileName()
    try {
        $argString = ($Arguments | ForEach-Object { if ($_ -match '[\s"]') { '"' + ($_ -replace '"', '\"') + '"' } else { $_ } }) -join ' '
        $proc = Start-Process -FilePath $LoaderExe -ArgumentList $argString -WindowStyle Hidden -PassThru -RedirectStandardOutput $outTmp -RedirectStandardError $errTmp
        $exited = $proc.WaitForExit($TimeoutSec * 1000)
        if (-not $exited) {
            try { $proc.Kill() } catch { }
            try { $proc.WaitForExit(5000) | Out-Null } catch { }
        }
        $stdout = ''
        $stderr = ''
        if (Test-Path -LiteralPath $outTmp) { try { $stdout = [System.IO.File]::ReadAllText($outTmp) } catch { } }
        if (Test-Path -LiteralPath $errTmp) { try { $stderr = [System.IO.File]::ReadAllText($errTmp) } catch { } }
        return [pscustomobject]@{
            ExitCode = if ($exited) { $proc.ExitCode } else { $null }
            TimedOut = (-not $exited)
            Output   = ($stdout + "`n" + $stderr)
        }
    }
    finally {
        Remove-Item -LiteralPath @($outTmp, $errTmp) -Force -ErrorAction SilentlyContinue
    }
}

# Посев кэша лоадера уже актуален? --launcher-update печатает «актуален»/
# "up to date" и версия совпадает с версией кэша. Любой другой исход
# (таймаут, попытка загрузки, другая версия) — посев выполняем поверх
# (процессы MCP на момент шага деплоя не работают).
function Test-CoreBslSeedCurrent {
    param([string]$LoaderExe, [string]$CacheVersion)
    $r = Invoke-CoreBslLoader -LoaderExe $LoaderExe -Arguments @('--launcher-update') -TimeoutSec 60
    if ($r.TimedOut) { return $false }
    if ($r.Output -notmatch 'актуален|up to date') { return $false }
    $m = [regex]::Match($r.Output, '(?i)bsl-analyzer\s+v?(\d+(?:\.\d+)+)')
    if ($m.Success) {
        return ($m.Groups[1].Value -eq $CacheVersion)
    }
    # Версии в выводе нет — сверяемся с сайдкаром .app-version в bin лоадера.
    $sidecar = Join-Path (Get-CoreBslDataDir) 'bin\.app-version'
    if (Test-Path -LiteralPath $sidecar -PathType Leaf) {
        $v = ''
        try { $v = [System.IO.File]::ReadAllText($sidecar) } catch { }
        return ($v.Trim() -eq $CacheVersion)
    }
    return $false
}

# Посев кэша лоадера <данные>\bin\ РОВНО четырьмя файлами (структура по
# crates/bsl-launcher/src/cache.rs):
#   bsl-analyzer-app.exe   — копия приложения (stable);
#   bsl-analyzer-<версия>  — вторая копия приложения, имя БЕЗ расширения;
#   current                — ровно одна строка "bsl-analyzer-<версия>"
#                            (ASCII, без BOM) — ЕДИНСТВЕННЫЙ источник
#                            «установленной версии» для лоадера; без него
#                            лоадер считает установку отсутствующей и уходит
#                            в сеть (ensure_analyzer: None -> download_latest);
#   .app-version           — строка "<версия>" (ASCII, без BOM).
function Set-CoreBslLoaderSeed {
    param(
        [string]$AppExe,
        [string]$Version,
        [string]$Step = '11-bsl-analyzer'
    )
    $bin = Join-Path (Get-CoreBslDataDir) 'bin'
    New-Item -ItemType Directory -Path $bin -Force | Out-Null
    Copy-Item -LiteralPath $AppExe -Destination (Join-Path $bin 'bsl-analyzer-app.exe') -Force
    Copy-Item -LiteralPath $AppExe -Destination (Join-Path $bin ('bsl-analyzer-' + $Version)) -Force
    $ascii = [System.Text.Encoding]::ASCII
    [System.IO.File]::WriteAllText((Join-Path $bin 'current'), ('bsl-analyzer-' + $Version), $ascii)
    [System.IO.File]::WriteAllText((Join-Path $bin '.app-version'), $Version, $ascii)
    Write-StepProgress -Step $Step -Detail "Кэш лоадера засеян: $bin (версия $Version)"
}

# Верификация установки (обязательная, по обеим веткам — кэш и fallback):
# 1) --launcher-update печатает «актуален»/"up to date" и НЕ уходит в загрузку;
# 2) --version печатает "bsl-analyzer <версия>" — это доказывает, что лоадер
#    нашёл и запустил приложение (только лоадер без приложения = НЕ установлено).
# Для ветки кэша версия сверяется с версией кэша, для fallback — достаточно
# наличия любой версии в выводе.
function Test-CoreBslInstalled {
    param(
        [string]$LoaderExe,
        [string]$ExpectedVersion = ''
    )
    $reasons = @()

    $upd = Invoke-CoreBslLoader -LoaderExe $LoaderExe -Arguments @('--launcher-update') -TimeoutSec 120
    $updateOk = (-not $upd.TimedOut) -and ($upd.Output -match 'актуален|up to date') -and ($upd.Output -notmatch 'Загрузка бинарника')
    if (-not $updateOk) {
        if ($upd.TimedOut) { $reasons += '--launcher-update не ответил за отведенное время (таймаут)' }
        else { $reasons += ('--launcher-update не подтвердил «актуален» (вывод: ' + (($upd.Output -split "`r?`n" | Select-Object -First 3) -join ' | ').Trim() + ')') }
    }

    $ver = Invoke-CoreBslLoader -LoaderExe $LoaderExe -Arguments @('--version') -TimeoutSec 60
    $versionText = ''
    $m = [regex]::Match($ver.Output, '(?i)bsl-analyzer\s+v?(\d+(?:\.\d+)+)')
    if ($m.Success) { $versionText = $m.Groups[1].Value }
    $versionOk = $false
    if ($ExpectedVersion) {
        $versionOk = ($versionText -eq $ExpectedVersion.Trim().TrimStart('v', 'V'))
    }
    else {
        $versionOk = [bool]$versionText
    }
    if (-not $versionOk) {
        if ($versionText) { $reasons += ("--version вернул '$versionText' вместо ожидаемой '$ExpectedVersion'") }
        else { $reasons += '--version не показал версию приложения — лоадер не смог запустить bsl-analyzer-app' }
    }

    return [pscustomobject]@{
        Ok        = ($updateOk -and $versionOk)
        UpdateOk  = $updateOk
        VersionOk = $versionOk
        Version   = $versionText
        Reason    = ($reasons -join '; ')
    }
}

# Установка bsl-analyzer. Приоритет: валидный офлайн-кэш
# bslAnalyzerCacheDir\<версия>\ (лоадер + приложение + checksums.txt, sha256
# сверяются) → официальный install.ps1 (после него принудительный
# --launcher-update с ретряями и таймаутами) → предупреждение, шаг НЕ валится
# («Продолжаю без анализатора»). Установка из кэша — две части, обе обязательны:
# лоадер в %LOCALAPPDATA%\Programs\bsl-analyzer (занятый exe → rename
# *.old-<guid>, удаление старого в конце шага) и посев кэша лоадера (4 файла).
# Признак «уже установлен» по одному Test-Path лоадера больше не используется —
# итог подтверждается верификацией (--launcher-update + --version). Затем
# toml + kilo.json (workspace с --cache-dir в build\bsl-analyzer-cache проекта)
# + USER-RULES.md.
function Install-CoreBslAnalyzer {
    param(
        [string]$ProjectDir,
        [string]$ProjectRoot,
        [string]$BslAnalyzerDir = '',
        [string]$BslAnalyzerVersion = '',
        [string]$BslAnalyzerCacheDir = 'C:\1C_Bases\AI\tools\bsl-analyzer',
        [switch]$SkipBslAnalyzer,
        [string]$Step = '11-bsl-analyzer'
    )
    if (-not $BslAnalyzerDir) { $BslAnalyzerDir = Join-Path $env:LOCALAPPDATA 'Programs\bsl-analyzer' }
    $analyzerExe = Join-Path $BslAnalyzerDir 'bsl-analyzer.exe'

    if ($SkipBslAnalyzer) {
        Write-StepEvent -Step $Step -Phase 'skipped' -Detail 'skipBslAnalyzer задан — установка пропущена'
        Write-Host '  skipBslAnalyzer задан: установка пропущена.' -ForegroundColor DarkGray
        Write-BslLog 'bsl-analyzer: установка пропущена (skipBslAnalyzer)'
        return
    }

    $oldExeToDelete = ''
    $cacheVersion = ''
    $cache = Resolve-CoreBslCache -CacheRoot $BslAnalyzerCacheDir -RequestedVersion $BslAnalyzerVersion

    if ($cache) {
        # --- Ветка кэша ---
        $cacheVersion = $cache.Version
        Write-Host "  Найден офлайн-кэш bsl-analyzer $($cache.Version): $($cache.Root)" -ForegroundColor Yellow
        Write-StepProgress -Step $Step -Detail "Установка из офлайн-кэша версии $($cache.Version)"

        # Часть 1: лоадер. Целевой exe занят работающим процессом — паттерн
        # install.ps1: rename в *.old-<guid>, копия, удаление старого в конце шага.
        try {
            New-Item -ItemType Directory -Path $BslAnalyzerDir -Force | Out-Null
            if (Test-Path -LiteralPath $analyzerExe -PathType Leaf) {
                try {
                    Copy-Item -LiteralPath $cache.LauncherExe -Destination $analyzerExe -Force
                }
                catch {
                    $oldName = 'bsl-analyzer.old-' + [guid]::NewGuid().ToString('N') + '.exe'
                    Rename-Item -LiteralPath $analyzerExe -NewName $oldName -Force
                    Copy-Item -LiteralPath $cache.LauncherExe -Destination $analyzerExe -Force
                    $oldExeToDelete = Join-Path $BslAnalyzerDir $oldName
                    Write-StepProgress -Step $Step -Detail "Целевой exe был занят — старый лоадер переименован в $oldName"
                }
            }
            else {
                Copy-Item -LiteralPath $cache.LauncherExe -Destination $analyzerExe -Force
            }
        }
        catch {
            Write-Host "  Не удалось установить лоадер из кэша: $_" -ForegroundColor Yellow
            Write-BslLog "bsl-analyzer: лоадер из кэша не установлен ($_)"
        }

        # Часть 2: посев кэша лоадера (4 файла) с идемпотентностью.
        if (Test-Path -LiteralPath $analyzerExe -PathType Leaf) {
            try {
                if (Test-CoreBslSeedCurrent -LoaderExe $analyzerExe -CacheVersion $cacheVersion) {
                    Write-StepProgress -Step $Step -Detail "Кэш лоадера уже засеян версией $cacheVersion — посев пропущен"
                }
                else {
                    Set-CoreBslLoaderSeed -AppExe $cache.AppExe -Version $cacheVersion -Step $Step
                }
            }
            catch {
                Write-Host "  Посев кэша лоадера не удался: $_" -ForegroundColor Yellow
                Write-BslLog "bsl-analyzer: посев кэша лоадера не удался ($_)"
            }
        }
    }
    else {
        # --- Fallback: официальный install.ps1 ---
        $hadLoader = Test-Path -LiteralPath $analyzerExe -PathType Leaf
        $stateWord = if ($hadLoader) { 'лоадер есть, приложения нет' } else { 'не установлено ничего' }
        Write-Host "  Офлайн-кэш bsl-analyzer не найден или невалиден ($BslAnalyzerCacheDir); текущее состояние: $stateWord" -ForegroundColor Yellow
        Write-Host "  Устанавливаю bsl-analyzer (официальный install.ps1) -> $BslAnalyzerDir..." -ForegroundColor Yellow
        Write-StepProgress -Step $Step -Detail 'Скачивание и установка bsl-analyzer (install.ps1)'
        try {
            $analyzerInstallerUrl = 'https://raw.githubusercontent.com/itrous/bsl-analyzer/develop/scripts/install.ps1'
            $analyzerInstallerText = (Invoke-WebRequest -Uri $analyzerInstallerUrl -UseBasicParsing -TimeoutSec 120).Content
            $analyzerInstallArgs = @{ NoPathUpdate = $true }
            if ($BslAnalyzerVersion) { $analyzerInstallArgs.Version = $BslAnalyzerVersion }
            & ([scriptblock]::Create($analyzerInstallerText)) @analyzerInstallArgs
        }
        catch {
            Write-Host "  Установка bsl-analyzer не удалась: $_" -ForegroundColor Yellow
            Write-BslLog "bsl-analyzer: установка не удалась ($_)"
        }
        if (Test-Path -LiteralPath $analyzerExe -PathType Leaf) {
            # install.ps1 ставит только лоадер — приложение лоадер качает сам при
            # первом запуске. Форсируем штатной командой --launcher-update
            # (подсказка установщика) с ретряями и таймаутом.
            Write-StepProgress -Step $Step -Detail 'Догрузка приложения: bsl-analyzer --launcher-update (до 3 попыток)'
            for ($attempt = 1; $attempt -le 3; $attempt++) {
                $r = Invoke-CoreBslLoader -LoaderExe $analyzerExe -Arguments @('--launcher-update') -TimeoutSec 180
                if ((-not $r.TimedOut) -and ($r.Output -match 'актуален|up to date') -and ($r.Output -notmatch 'Загрузка бинарника')) { break }
                if ($attempt -lt 3) { Start-Sleep -Seconds 3 }
            }
        }
    }

    $analyzerReady = Test-Path -LiteralPath $analyzerExe -PathType Leaf
    if (-not $analyzerReady) {
        # «Нет ничего»: лоадера нет — MCP-конфиг не пишем.
        $warn = 'Установлен только лоадер — MCP bsl-analyzer работать не будет. Перенесите кэш в tools\bsl-analyzer\<версия>\ или скачайте приложение вручную при рабочей сети'
        Write-Host ('  ПРЕДУПРЕЖДЕНИЕ: ' + $warn) -ForegroundColor Yellow
        Write-StepEvent -Step $Step -Phase 'skipped' -Detail ('bsl-analyzer недоступен (лоадер не установлен) — настройка пропущена. ' + $warn)
        Write-BslLog 'bsl-analyzer: лоадер не установлен, настройка пропущена'
        return
    }

    # Верификация (обязательная, по обеим веткам).
    $check = Test-CoreBslInstalled -LoaderExe $analyzerExe -ExpectedVersion $cacheVersion
    if ($check.Ok) {
        $verText = if ($check.Version) { ", версия $($check.Version)" } else { '' }
        Write-StepEvent -Step $Step -Phase 'progress' -Detail "Верификация пройдена${verText}: --launcher-update «актуален», --version запустил приложение"
        Write-BslLog "bsl-analyzer: верификация пройдена$verText"
    }
    else {
        $warn = 'Установлен только лоадер — MCP bsl-analyzer работать не будет. Перенесите кэш в tools\bsl-analyzer\<версия>\ или скачайте приложение вручную при рабочей сети. Причина: ' + $check.Reason
        Write-Host ('  ВНИМАНИЕ: ' + $warn) -ForegroundColor Yellow
        Write-StepEvent -Step $Step -Phase 'progress' -Detail ('ПРЕДУПРЕЖДЕНИЕ: ' + $warn)
        Write-BslLog ('bsl-analyzer: верификация не пройдена — ' + $check.Reason)
    }

    # Проектный кэш индексов: индекс workspace (резидентная база + граф,
    # гигабайты) живет ВНУТРИ проекта, а не в %LOCALAPPDATA%. Явная база
    # --cache-dir лоадером автоматически не подметается; смена cache-dir
    # означает холодную перестройку индекса. Reference-запись не трогается.
    $workspaceCacheDir = Join-Path $ProjectDir 'build\bsl-analyzer-cache'
    New-Item -ItemType Directory -Path $workspaceCacheDir -Force | Out-Null

    Set-CoreBslAnalyzerToml -ProjectRoot $ProjectRoot -SourceRoot 'src/cf'
    Set-CoreKiloBslAnalyzerMcp -ProjectRoot $ProjectRoot -AnalyzerExe $analyzerExe -WorkspaceCacheDir $workspaceCacheDir
    Add-CoreUserRulesBlock -ProjectRoot $ProjectRoot `
        -MarkerBegin '<!-- bsl-analyzer: deploy-new-1c-project managed block -->' `
        -MarkerEnd '<!-- end bsl-analyzer managed block -->' `
        -BlockTemplate @'

## bsl-analyzer - локальный валидатор BSL

Серверы {PLACEHOLDER} установлены развёртыванием этого проекта. Штатная цепочка
валидаторов правил (syntaxcheck / check_1c_code / review_1c_code) рассчитана
на 1c-syntax-checker-mcp и 1c-code-check-mcp, которые в данном проекте не
развёрнуты. Пока это так, роль локального статического валидатора BSL
выполняет bsl-analyzer: перед сдачей изменения прогоняй его инструменты
(diagnostics, search, symbol_info, graph) по затронутым модулям вместо
недоступного syntaxcheck. Метаданные, запросы и данные по-прежнему проверять
через 1c-data-mcp; bsl-analyzer не заменяет проверку результата в ИБ.
'@ `
        -PlaceholderValue 'bsl-analyzer-workspace, bsl-analyzer-reference'

    if ($check.Ok) {
        Write-StepEvent -Step $Step -Phase 'success' -Detail 'bsl-analyzer.toml, .kilo/kilo.json (workspace/reference, workspace с --cache-dir), USER-RULES.md обновлены'
        Write-Host '  Готово: bsl-analyzer.toml, .kilo/kilo.json (bsl-analyzer-workspace / bsl-analyzer-reference), USER-RULES.md.' -ForegroundColor Green
        Write-BslLog 'bsl-analyzer: bsl-analyzer.toml + .kilo/kilo.json (workspace/reference) + USER-RULES.md обновлены'
    }
    else {
        Write-StepEvent -Step $Step -Phase 'success' -Detail 'Настройки записаны; ПРЕДУПРЕЖДЕНИЕ: установлен только лоадер — MCP bsl-analyzer работать не будет. Перенесите кэш в tools\bsl-analyzer\<версия>\ или скачайте приложение вручную при рабочей сети'
        Write-Host '  Настройки записаны, но приложение не работает — см. предупреждение выше.' -ForegroundColor Yellow
        Write-BslLog 'bsl-analyzer: настройки записаны при нерабочем приложении (только лоадер)'
    }

    if ($oldExeToDelete) {
        Remove-Item -LiteralPath $oldExeToDelete -Force -ErrorAction SilentlyContinue
    }
}

# mcp-bsl-platform-context: справка платформы 1С (fat-JAR с GitHub Releases,
# java 17+). Jar общий на все проекты (-PlatformContextDir). kilo.json получает
# bsl-platform-context (stdio) с --platform-path выбранной платформы.
function Install-CorePlatformContext {
    param(
        [string]$ProjectDir,
        [string]$ProjectRoot,
        [string]$PlatformDir,
        [string]$JavaPath = '',
        [string]$PlatformContextDir = 'C:\1C_Bases\AI\tools\mcp-bsl-context',
        [string]$PlatformContextVersion = 'latest',
        [switch]$SkipPlatformContext,
        [string]$Step = '12-platform-context'
    )
    $contextJarPath = $null
    $javaExe = $null

    if ($SkipPlatformContext) {
        Write-StepEvent -Step $Step -Phase 'skipped' -Detail 'skipPlatformContext задан — установка пропущена'
        Write-Host '  skipPlatformContext задан: установка пропущена.' -ForegroundColor DarkGray
        Write-BslLog 'mcp-bsl-platform-context: установка пропущена (skipPlatformContext)'
        return
    }

    # 1. Java 17+
    $javaCandidate = $null
    if ($JavaPath) {
        $javaCandidate = $JavaPath
        if (-not (Test-Path -LiteralPath $javaCandidate)) {
            Write-Host "  -JavaPath не найден: $JavaPath" -ForegroundColor Yellow
            $javaCandidate = $null
        }
    }
    else {
        $javaCandidate = (Get-Command java -ErrorAction SilentlyContinue).Source
    }
    if ($javaCandidate) {
        $javaVersionText = ''
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        try { $javaVersionText = (& $javaCandidate -version 2>&1 | Out-String) } catch { } finally { $ErrorActionPreference = $prevEap }
        $javaMajor = [regex]::Match($javaVersionText, 'version "(\d+)').Groups[1].Value
        if ($javaMajor -and [int]$javaMajor -lt 17) {
            Write-Host "  Найден java $javaMajor, а нужен 17+ — mcp-bsl-platform-context пропущен." -ForegroundColor Yellow
            Write-BslLog "mcp-bsl-platform-context: java $javaMajor < 17, пропущен"
            $javaCandidate = $null
        }
        else {
            $javaExe = $javaCandidate
            if (-not $javaMajor) {
                Write-Host '  Не удалось определить версию java — считаю подходящей.' -ForegroundColor DarkGray
            }
        }
    }
    else {
        Write-StepEvent -Step $Step -Phase 'skipped' -Detail 'java не найдена (нужен JDK 17+)'
        Write-Host '  java не найдена в PATH: mcp-bsl-platform-context пропущен (нужен JDK 17+ или javaPath).' -ForegroundColor Yellow
        Write-BslLog 'mcp-bsl-platform-context: java не найдена, пропущен'
    }

    # 2. Jar: переиспользуем скачанный ранее, иначе качаем релиз
    if ($javaExe) {
        try {
            New-Item -ItemType Directory -Path $PlatformContextDir -Force | Out-Null
            $jarVersion = ''
            if ($PlatformContextVersion -and $PlatformContextVersion -ne 'latest') {
                $exactJar = Join-Path $PlatformContextDir ("mcp-bsl-context-$PlatformContextVersion.jar")
                $jarVersion = $PlatformContextVersion
                if (Test-Path -LiteralPath $exactJar) {
                    $contextJarPath = $exactJar
                }
            }
            else {
                $existingJar = Get-ChildItem -LiteralPath $PlatformContextDir -Filter 'mcp-bsl-context-*.jar' -ErrorAction SilentlyContinue |
                    Sort-Object Name -Descending | Select-Object -First 1
                if ($existingJar) {
                    $contextJarPath = $existingJar.FullName
                }
            }
            if (-not $contextJarPath) {
                if (-not $jarVersion) {
                    Write-Host '  Определяю последний релиз mcp-bsl-platform-context...' -ForegroundColor DarkGray
                    $releaseTag = (Invoke-RestMethod -Uri 'https://api.github.com/repos/alkoleft/mcp-bsl-platform-context/releases/latest' -TimeoutSec 60).tag_name
                    $jarVersion = $releaseTag.TrimStart('v')
                }
                $jarUrl = 'https://github.com/alkoleft/mcp-bsl-platform-context/releases/download/v' + $jarVersion + '/mcp-bsl-context-' + $jarVersion + '.jar'
                $contextJarPath = Join-Path $PlatformContextDir ("mcp-bsl-context-$jarVersion.jar")
                Write-Host "  Скачиваю $jarUrl (~42 МБ)..." -ForegroundColor Yellow
                Write-StepProgress -Step $Step -Detail "Скачивание jar $jarVersion (~42 МБ)"
                $prevProgress = $ProgressPreference
                $ProgressPreference = 'SilentlyContinue'
                try {
                    Invoke-WebRequest -Uri $jarUrl -OutFile $contextJarPath -TimeoutSec 600 -UseBasicParsing
                }
                finally {
                    $ProgressPreference = $prevProgress
                }
            }
            Write-Host "  Jar: $contextJarPath" -ForegroundColor Green
        }
        catch {
            Write-Host "  Установка mcp-bsl-platform-context не удалась: $_" -ForegroundColor Yellow
            Write-Host '  Продолжаю без справочного сервера.' -ForegroundColor Yellow
            Write-BslLog "mcp-bsl-platform-context: установка не удалась ($_)"
            $contextJarPath = $null
        }
    }

    # 3. kilo.json + USER-RULES.md
    if ($contextJarPath -and $javaExe) {
        Set-CoreKiloMcpEntry -ProjectRoot $ProjectRoot -ServerId 'bsl-platform-context' -Command @(
            $javaExe, '-Dfile.encoding=UTF-8', '-jar', $contextJarPath, '--platform-path', $PlatformDir
        )
        Add-CoreUserRulesBlock -ProjectRoot $ProjectRoot `
            -MarkerBegin '<!-- bsl-platform-context: deploy-new-1c-project managed block -->' `
            -MarkerEnd '<!-- end bsl-platform-context managed block -->' `
            -BlockTemplate @'

## bsl-platform-context - справка платформы 1С

Сервер {PLACEHOLDER} установлен развёртыванием этого проекта. Инструменты: search
(нечеткий поиск по API), info (детали функции/типа), getMember / getMembers
(методы и свойства типа), getConstructors (конструкторы). Прежде чем
использовать встроенную функцию, метод или свойство платформы 1С, сверяй
сигнатуру с этим сервером - не бери её из памяти модели. Для диагностики кода
проекта используй bsl-analyzer, для метаданных и данных базы - 1c-data-mcp.
'@ `
            -PlaceholderValue 'bsl-platform-context'
        Write-StepEvent -Step $Step -Phase 'success' -Detail "kilo.json (bsl-platform-context, jar: $contextJarPath) + USER-RULES.md"
        Write-Host '  Готово: .kilo/kilo.json (bsl-platform-context), USER-RULES.md.' -ForegroundColor Green
        Write-BslLog "mcp-bsl-platform-context: kilo.json (bsl-platform-context, jar: $contextJarPath, platform: $PlatformDir) + USER-RULES.md обновлены"
    }
    else {
        Write-StepEvent -Step $Step -Phase 'skipped' -Detail 'Jar или java недоступны — настройка пропущена'
    }
}
