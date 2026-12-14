param(
    [string]$OutputPath = ".env",
    [switch]$GenerateDashboardPassword
)

if ((Test-Path $OutputPath) -and ($OutputPath -eq ".env")) {
    Write-Host ".env ya existe. No se sobrescribirá sin permiso explícito." -ForegroundColor Yellow
    exit 0
}

function New-RandomHex($length = 32) {
    $bytes = New-Object byte[] ($length / 2)
    [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    return [BitConverter]::ToString($bytes) -replace '-' -join '' | ForEach-Object { $_.ToLower() }
}

$gt = "g_" + (New-RandomHex 40) + "A1"
$it = "i_" + (New-RandomHex 40) + "B2"
$pgPw = New-RandomHex 32
$dashPass = New-RandomHex 24

# Generate salted password hash via node script execution
$salt = New-RandomHex 16
$tempScript = [System.IO.Path]::GetTempFileName() + ".js"
$jsCode = @"
const crypto = require('crypto');
const salt = '$salt';
const password = '$dashPass';
const hash = crypto.scryptSync(password, salt, 64).toString('hex');
console.log(salt + ':' + hash);
"@
[System.IO.File]::WriteAllText($tempScript, $jsCode)
$dashHash = & node $tempScript
Remove-Item $tempScript -ErrorAction SilentlyContinue

$envContent = @"
GATEWAY_API_TOKEN=$gt
INTERNAL_API_TOKEN=$it
POSTGRES_DB=council_v52
POSTGRES_USER=council
POSTGRES_PASSWORD=$pgPw
DASHBOARD_PASSWORD_HASH=$dashHash
PORT=8081
INTERNAL_PORT=8082
N8N_PORT=5679
ALLOWED_HOSTS=localhost,127.0.0.1,gateway
INTERNAL_ALLOWED_HOSTS=gateway,localhost,127.0.0.1
CORS_ORIGINS=http://localhost:8081,http://127.0.0.1:8081
"@

Set-Content -Path $OutputPath -Value $envContent -Encoding utf8
Write-Host "Configuración generada exitosamente en $OutputPath" -ForegroundColor Green

if ($GenerateDashboardPassword) {
    Write-Host "Contraseña inicial generada para el Dashboard: $dashPass" -ForegroundColor Cyan
}
