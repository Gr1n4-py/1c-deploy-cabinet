# Минимальные self-тесты чистых функций runner-модулей (ревью 4.7).
# Запуск: powershell -NoProfile -ExecutionPolicy Bypass -File tests\run-tests.ps1
# Без внешних зависимостей: Pester не требуется, ассерты на throw.
# Покрыто: Hide-CoreSecrets, Set-DevEnvValue, Set-ApachePublicationBlock.

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Import-Module (Join-Path $root 'runner\Modules\Core.Common.psm1') -Force
Import-Module (Join-Path $root 'runner\Modules\Core.Publish.psm1') -Force

$script:failed = 0
$script:passed = 0

function Assert-Equal {
    param([string]$Name, $Actual, $Expected)
    if ("$Actual" -ne "$Expected") {
        Write-Host "FAIL $Name" -ForegroundColor Red
        Write-Host "  ожидалось: $Expected"
        Write-Host "  фактически: $Actual"
        $script:failed++
    }
    else {
        Write-Host "OK   $Name" -ForegroundColor Green
        $script:passed++
    }
}

# ---------- Hide-CoreSecrets (ревью 1.4) ----------
Assert-Equal 'Hide: --password=' (Hide-CoreSecrets 'ibcmd infobase --password=Secret1 --user=a') 'ibcmd infobase --password=*** --user=a'
Assert-Equal 'Hide: -db-password quoted' (Hide-CoreSecrets 'mcp-1c -install C:\b -db-password "pass word" -db-user u') 'mcp-1c -install C:\b -db-password *** -db-user u'
Assert-Equal 'Hide: /P quoted' (Hide-CoreSecrets '1cv8 DESIGNER /N"a" /P"pw" /Out C:\l') '1cv8 DESIGNER /N"a" /P *** /Out C:\l'
Assert-Equal 'Hide: /P plain' (Hide-CoreSecrets '1cv8 DESIGNER /N a /P pw') '1cv8 DESIGNER /N a /P ***'
Assert-Equal 'Hide: обычный текст не тронут' (Hide-CoreSecrets 'HTTP/Password1 путь C:\x') 'HTTP/Password1 путь C:\x'

# ---------- Set-DevEnvValue (ревью 2.13 + идемпотентность) ----------
$tmp = Join-Path $env:TEMP ("cabinet-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
try {
    $envFile = Join-Path $tmp '.dev.env'
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)

    [System.IO.File]::WriteAllText($envFile, "IB_USER=admin`r`nIB_PASSWORD=old`r`n", $utf8NoBom)
    Set-DevEnvValue -Path $envFile -Key 'IB_PASSWORD' -Value 'new'
    $c = [System.IO.File]::ReadAllText($envFile)
    Assert-Equal 'DevEnv: значение обновлено' ($c -match '(?m)^IB_PASSWORD=new\r?$') $true
    Assert-Equal 'DevEnv: прочие строки на месте' ($c -match '(?m)^IB_USER=admin\r?$') $true

    # закомментированный ключ должен стать активным (ревью 2.13)
    [System.IO.File]::WriteAllText($envFile, "# IB_PASSWORD=old`r`n", $utf8NoBom)
    Set-DevEnvValue -Path $envFile -Key 'IB_PASSWORD' -Value 'new'
    $c = [System.IO.File]::ReadAllText($envFile)
    Assert-Equal 'DevEnv: закомментированный ключ раскомментирован' ($c -match '(?m)^IB_PASSWORD=new\r?$') $true
    Assert-Equal 'DevEnv: старая закомментированная строка удалена' ($c -match '#\s*IB_PASSWORD') $false

    # отсутствующий ключ добавляется
    [System.IO.File]::WriteAllText($envFile, "A=1`r`n", $utf8NoBom)
    Set-DevEnvValue -Path $envFile -Key 'B' -Value '2'
    $c = [System.IO.File]::ReadAllText($envFile)
    Assert-Equal 'DevEnv: новый ключ добавлен' ($c -match '(?m)^B=2\r?$') $true

    # идемпотентность: повторный прогон не дублирует строки
    Set-DevEnvValue -Path $envFile -Key 'B' -Value '2'
    $count = [regex]::Matches([System.IO.File]::ReadAllText($envFile), '(?m)^B=2\r?$').Count
    Assert-Equal 'DevEnv: идемпотентность (ровно одна B=2)' $count 1
}
finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

# ---------- Set-ApachePublicationBlock (ревью 2.16-related, идемпотентность) ----------
$tmp2 = Join-Path $env:TEMP ("cabinet-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp2 -Force | Out-Null
try {
    $conf = Join-Path $tmp2 '1c-publications.conf'
    Set-ApachePublicationBlock -FilePath $conf -BlockId 'alpha' -BlockText 'Alias "/alpha" "C:/p1/"'
    $c = [System.IO.File]::ReadAllText($conf)
    Assert-Equal 'PubBlock: блок создан' ($c -match '# project: alpha') $true

    Set-ApachePublicationBlock -FilePath $conf -BlockId 'alpha' -BlockText 'Alias "/alpha" "C:/p1-new/"'
    $c = [System.IO.File]::ReadAllText($conf)
    Assert-Equal 'PubBlock: идемпотентная замена (один Alias)' ([regex]::Matches($c, 'Alias "/alpha"').Count) 1
    Assert-Equal 'PubBlock: текст блока обновлен' ($c -match 'C:/p1-new/') $true

    Set-ApachePublicationBlock -FilePath $conf -BlockId 'beta' -BlockText 'Alias "/beta" "C:/p2/"'
    $c = [System.IO.File]::ReadAllText($conf)
    Assert-Equal 'PubBlock: два блока сосуществуют' ([regex]::Matches($c, '# project: ').Count) 2
    Assert-Equal 'PubBlock: alpha не потерян' ($c -match '# project: alpha') $true
}
finally {
    Remove-Item -LiteralPath $tmp2 -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ''
if ($script:failed -gt 0) {
    Write-Host "ПРОВАЛЕНО тестов: $script:failed (прошло: $script:passed)" -ForegroundColor Red
    exit 1
}
Write-Host "Все тесты прошли ($script:passed)." -ForegroundColor Green
exit 0
