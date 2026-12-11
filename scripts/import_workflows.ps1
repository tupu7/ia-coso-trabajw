# Windows + Docker Desktop (PowerShell). Requiere python3 en PATH (o ejecuta gen_workflows.py a mano; los JSON ya vienen generados).
$ErrorActionPreference = 'Stop'; Set-Location (Join-Path $PSScriptRoot '..')
python scripts/gen_workflows.py; python scripts/validate_workflows.py
docker compose exec -T n8n n8n import:workflow --separate --input=/workflows
foreach ($id in 'mcMainOrch0001','mcProviderHlth01','mcRecovery00001') {
  docker compose exec -T n8n n8n update:workflow --id=$id --active=true
  if ($LASTEXITCODE -ne 0) { docker compose exec -T n8n n8n publish:workflow --id=$id }
}
docker compose restart n8n
Write-Host 'Importados. Verifica: curl http://127.0.0.1:5678/webhook/mc-providers'
