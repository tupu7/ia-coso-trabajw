# Verificación SOLO LECTURA de un clon del repo: secretos, .gitignore, historial y archivos esperados. No modifica nada.
$ErrorActionPreference = 'Continue'; $bad = 0; function Fail($m) { Write-Host "FALLO: $m" -ForegroundColor Red; $script:bad++ }; function Ok($m) { Write-Host "OK:    $m" -ForegroundColor Green }
Set-Location (Join-Path $PSScriptRoot '..')
git rev-parse --is-inside-work-tree 2>$null | Out-Null; if ($LASTEXITCODE -ne 0) { Write-Host 'No es un repositorio Git'; exit 2 }
Write-Host ("Rama: " + (git rev-parse --abbrev-ref HEAD)); Write-Host ("Último commit: " + (git log -1 --format='%h %s')); Write-Host ("Remotos: " + ((git remote -v) -replace '//[^/@\s]+@', '//***@' -join ' | '))
# .gitignore sin BOM y con las reglas necesarias
$gi = [IO.File]::ReadAllBytes('.gitignore'); if ($gi.Length -ge 3 -and $gi[0] -eq 0xEF -and $gi[1] -eq 0xBB -and $gi[2] -eq 0xBF) { Fail '.gitignore tiene BOM (la primera regla no funciona)' } else { Ok '.gitignore sin BOM' }
$txt = Get-Content .gitignore -Raw; foreach ($r in '.env', '.env.*', '!.env.example', 'node_modules/') { if ($txt -notmatch [regex]::Escape($r)) { Fail ".gitignore no contiene '$r'" } }
# archivos versionados peligrosos
$tracked = git ls-files; $env = $tracked | Where-Object { $_ -match '(^|/)\.env($|\.)' -and $_ -notmatch '\.env\.example$' }; if ($env) { Fail ("archivos .env versionados: " + ($env -join ', ')) } else { Ok 'ningún .env versionado' }
$zip = $tracked | Where-Object { $_ -match '\.zip$|node_modules/' }; if ($zip) { Fail ("ZIP/node_modules versionados: " + ($zip -join ', ')) } else { Ok 'sin ZIP ni node_modules versionados' }
# historial completo
$hist = git log --all --diff-filter=A --name-only --format='' | Where-Object { $_ -match '(^|/)\.env($|\.)' -and $_ -notmatch '\.env\.example$' }; if ($hist) { Fail ("un .env ESTUVO en el historial: " + ($hist -join ', ') + ' -> rota esas claves') } else { Ok 'ningún .env en el historial' }
# patrones de claves en el contenido versionado
$hits = git grep -nIE 'AIza[0-9A-Za-z_-]{30,}|gsk_[0-9A-Za-z]{20,}|sk-or-[0-9A-Za-z-]{20,}' -- . 2>$null; if ($hits) { Fail 'posibles claves de API en el contenido (no se muestran)' } else { Ok 'sin patrones de claves de API en archivos versionados' }
$def = git grep -nI 'change_me' -- docker-compose.yml 2>$null; if ($def) { Fail 'docker-compose.yml conserva contraseñas por defecto' } else { Ok 'sin contraseñas por defecto en docker-compose.yml' }
# archivos esperados
foreach ($f in 'src/store.js','src/orchestrator.js','src/provider_client.js','frontend/server.js','docker-compose.yml','.env.example','package.json','db/init/01_schema.sql','db/init/02_lease_and_recovery.sql','docs/TEST_RESULTS.md','docs/CURRENT_STATUS.md') { if ($tracked -contains $f) { Ok "existe $f" } else { Fail "falta $f" } }
if ($bad -gt 0) { Write-Host "`n$bad problema(s)." -ForegroundColor Red; exit 1 } else { Write-Host "`nTodo correcto." -ForegroundColor Green }
