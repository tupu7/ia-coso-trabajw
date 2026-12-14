param(
    [string]$TestDbUrl = $env:TEST_DATABASE_URL
)

if (-s "$PSScriptRoot/../.env") {
    Get-Content "$PSScriptRoot/../.env" | ForEach-Object {
        if ($_ -match '^([^#=]+)=(.*)$') {
            [Environment]::SetEnvironmentVariable($Matches[1].Trim(), $Matches[2].Trim(), "Process")
        }
    }
}

if (-not $TestDbUrl) {
    $TestDbUrl = $env:TEST_DATABASE_URL
}

if (-not $TestDbUrl) {
    Write-Error "ERROR DE SEGURIDAD: TEST_DATABASE_URL no está definido. Las pruebas de PostgreSQL requieren una base de datos de pruebas dedicada y aislada (el nombre debe contener 'test')."
    exit 1
}

if ($TestDbUrl -notmatch "test") {
    Write-Error "ERROR DE SEGURIDAD CRÍTICO: La URL de la base de datos de pruebas ('$TestDbUrl') NO contiene la palabra 'test'. Operación rechazada para prevenir truncado accidental de datos de producción."
    exit 1
}

$env:TEST_DATABASE_URL = $TestDbUrl

Write-Host "Iniciando pruebas de PostgreSQL (postgres.test.js y postgres_fencing.test.js)..." -ForegroundColor Cyan

$failed = 0

node "tests/postgres.test.js"
if ($LASTEXITCODE -ne 0) {
    Write-Host "postgres.test.js falló con código $LASTEXITCODE" -ForegroundColor Red
    $failed = $LASTEXITCODE
}

node "tests/postgres_fencing.test.js"
if ($LASTEXITCODE -ne 0) {
    Write-Host "postgres_fencing.test.js falló con código $LASTEXITCODE" -ForegroundColor Red
    $failed = $LASTEXITCODE
}

node "tests/make_report.js"

if ($failed -ne 0) {
    Write-Error "Pruebas de PostgreSQL fallaron con código $failed."
    exit $failed
}

Write-Host "Todas las pruebas de PostgreSQL pasaron con éxito." -ForegroundColor Green
exit 0
