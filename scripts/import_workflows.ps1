# Importa los 4 workflows (opción A) en n8n (Docker Desktop). SIN VERIFICAR en una instancia real.
# Antes, en la UI de n8n (http://127.0.0.1:5678) crea DOS credenciales "Header Auth":
#   1) nombre "MC Gateway Internal Token": Name=Authorization, Value="Bearer <INTERNAL_API_TOKEN de tu .env>"
#   2) nombre "MC Webhook Auth": Name=X-MC-Key, Value=<un secreto nuevo para llamar a los webhooks de n8n>
# n8n asigna los IDs; este script los resuelve (export SIN --decrypted) y no imprime secretos.
$ErrorActionPreference = 'Stop'; Set-Location (Join-Path $PSScriptRoot '..')
$raw = docker compose exec -T n8n n8n export:credentials --all 2>$null | Out-String
$creds = ($raw.Substring($raw.IndexOf('['))) | ConvertFrom-Json
$gw = ($creds | Where-Object { $_.type -eq 'httpHeaderAuth' -and $_.name -eq 'MC Gateway Internal Token' } | Select-Object -First 1).id
$wh = ($creds | Where-Object { $_.type -eq 'httpHeaderAuth' -and $_.name -eq 'MC Webhook Auth' } | Select-Object -First 1).id
if (-not $gw -or -not $wh) { throw 'Faltan las credenciales "MC Gateway Internal Token" y/o "MC Webhook Auth" en n8n (ver cabecera del script).' }
$env:MC_GW_CRED_ID = $gw; $env:MC_WH_CRED_ID = $wh
python scripts/gen_workflows.py; python scripts/validate_workflows.py
docker compose exec -T n8n rm -rf /tmp/mc-workflows
docker compose cp workflows n8n:/tmp/mc-workflows
docker compose exec -T n8n n8n import:workflow --separate --input=/tmp/mc-workflows
foreach ($id in 'mcSubmitWait0001','mcRecovery00001','mcErrorHandler01','mcProviderHlth01') { docker compose exec -T n8n n8n update:workflow --id=$id --active=true }
docker compose restart n8n
Write-Host 'Importados y activados (verifica en la UI). Los nodos/parametros pueden requerir ajustes segun tu version de n8n.'
