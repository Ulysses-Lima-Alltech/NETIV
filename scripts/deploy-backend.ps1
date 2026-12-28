# Publica o backend do NETIV: snapshot do banco, build, migrations e atualizacao do ECS.
# -CentralizarAcesso: ao final, cria/ajusta os acessos ulysses e qmape (pede a senha).
# -SnapshotPronto <nome>: usa um snapshot ja criado no console, se o usuario do CLI nao puder criar.
param([switch]$CentralizarAcesso, [string]$Branch = 'main', [string]$SnapshotPronto)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$env:AWS_PAGER = ''
$env:AWS_DEFAULT_REGION = 'us-east-1'
$Account = '976232794437'
$Cluster = 'Netiv'
$Service = 'netiv-backend-svc'
$Registry = "$Account.dkr.ecr.us-east-1.amazonaws.com"
$Work = Join-Path ([IO.Path]::GetTempPath()) ('netiv-deploy-' + [guid]::NewGuid().ToString('N'))

function Step($text) { Write-Host "`n== $text" -ForegroundColor Cyan }
function Check($what) { if ($LASTEXITCODE -ne 0) { throw "Falhou: $what" } }
function Save-Json($value, $name) {
  $path = Join-Path $Work $name
  [IO.File]::WriteAllText($path, (ConvertTo-Json -InputObject $value -Depth 30), (New-Object System.Text.UTF8Encoding $false))
  return 'file://' + $path.Replace('\', '/')
}
function Invoke-Task($command, $environment, $label) {
  $override = @{ name = $Container; command = @($command) }
  if ($environment) { $override.environment = @($environment) }
  $file = Save-Json @{ containerOverrides = @($override) } 'overrides.json'
  try {
    $arn = aws ecs run-task --cluster $Cluster --launch-type FARGATE --task-definition $NewTask --network-configuration $Network --overrides $file --query 'tasks[0].taskArn' --output text
    Check $label
  } finally { Remove-Item (Join-Path $Work 'overrides.json') -Force -ErrorAction SilentlyContinue }
  if (-not $arn -or $arn -eq 'None') { throw "Falhou: $label (a tarefa nao iniciou)" }
  aws ecs wait tasks-stopped --cluster $Cluster --tasks $arn; Check $label
  $code = aws ecs describe-tasks --cluster $Cluster --tasks $arn --query 'tasks[0].containers[0].exitCode' --output text
  if ($code -ne '0') { throw "Falhou: $label (codigo $code). Veja os logs da tarefa $arn no ECS." }
}

New-Item -ItemType Directory -Path $Work | Out-Null
try {
  Step 'Conferindo ferramentas e conta'
  foreach ($tool in 'aws', 'docker', 'git') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "Instale: $tool" }
  }
  $current = aws sts get-caller-identity --query Account --output text; Check 'login na AWS (rode: aws configure)'
  if ($current -ne $Account) { throw "Conta AWS errada: $current" }
  docker info --format '{{.ServerVersion}}' | Out-Null; Check 'Docker (abra o Docker Desktop)'

  Step 'Lendo o servico atual'
  $svc = (aws ecs describe-services --cluster $Cluster --services $Service --output json | Out-String | ConvertFrom-Json).services[0]; Check 'leitura do servico'
  $OldTask = $svc.taskDefinition
  $Network = Save-Json $svc.networkConfiguration 'network.json'
  $def = (aws ecs describe-task-definition --task-definition $OldTask --output json | Out-String | ConvertFrom-Json).taskDefinition; Check 'leitura da task definition'
  $Container = $def.containerDefinitions[0].name
  Write-Host "Versao atual (para voltar): $OldTask"

  Step 'Baixando e montando a imagem'
  $src = Join-Path $Work 'src'
  git clone --quiet --depth 1 --branch $Branch https://github.com/Ulysses-Lima-Alltech/NETIV.git $src; Check 'git clone'
  $sha = git -C $src rev-parse --short HEAD; Check 'git rev-parse'
  $tag = "main-$sha-" + (Get-Date -Format 'yyyyMMddHHmmss')
  $image = "$Registry/netiv-backend:$tag"
  $platform = 'linux/amd64'
  if ($def.runtimePlatform -and $def.runtimePlatform.cpuArchitecture -eq 'ARM64') { $platform = 'linux/arm64' }
  docker build --platform $platform -f "$src/server/Dockerfile" -t $image $src; Check 'docker build'
  $login = aws ecr get-login-password; Check 'login no ECR'
  $login | docker login --username AWS --password-stdin $Registry; Check 'docker login'
  docker push $image; Check 'docker push'

  Step 'Snapshot do banco'
  if ($SnapshotPronto) { Write-Host "Usando o snapshot criado no console: $SnapshotPronto" }
  else {
    $url = ($def.containerDefinitions[0].environment | Where-Object { $_.name -eq 'DATABASE_URL' }).value
    $db = $null
    if ($url -match '@([^.:/]+)\.[^/]*rds\.amazonaws\.com') { $db = $Matches[1] }
    if (-not $db) { $db = Read-Host 'Nome do banco no RDS usado pelo NETIV' }
    $snapshot = "netiv-antes-$sha-" + (Get-Date -Format 'yyyyMMddHHmmss')
    aws rds create-db-snapshot --db-instance-identifier $db --db-snapshot-identifier $snapshot --query 'DBSnapshot.Status' --output text; Check 'snapshot'
    aws rds wait db-snapshot-available --db-snapshot-identifier $snapshot; Check 'espera do snapshot'
    Write-Host "Snapshot pronto: $snapshot"
  }

  Step 'Registrando a nova versao'
  $def.containerDefinitions[0].image = $image
  $new = [ordered]@{}
  foreach ($p in $def.PSObject.Properties) {
    if ($p.Name -notin 'taskDefinitionArn', 'revision', 'status', 'requiresAttributes', 'compatibilities', 'registeredAt', 'registeredBy', 'deregisteredAt') { $new[$p.Name] = $p.Value }
  }
  $file = Save-Json $new 'task.json'
  try {
    $NewTask = aws ecs register-task-definition --cli-input-json $file --query 'taskDefinition.taskDefinitionArn' --output text; Check 'registro da task definition'
  } finally { Remove-Item (Join-Path $Work 'task.json') -Force -ErrorAction SilentlyContinue }

  Step 'Aplicando migrations'
  Invoke-Task @('npm', 'run', 'migrate:deploy') $null 'migrations'

  Step 'Atualizando o servico'
  aws ecs update-service --cluster $Cluster --service $Service --task-definition $NewTask --query 'service.status' --output text; Check 'update-service'
  aws ecs wait services-stable --cluster $Cluster --services $Service
  $stable = $LASTEXITCODE
  $live = aws ecs describe-services --cluster $Cluster --services $Service --query 'services[0].taskDefinition' --output text
  if ($stable -ne 0 -or $live -ne $NewTask) {
    aws ecs update-service --cluster $Cluster --service $Service --task-definition $OldTask --query 'service.status' --output text
    throw "A nova versao nao estabilizou. Voltei para $OldTask."
  }

  if ($CentralizarAcesso) {
    Step 'Criando os dois acessos'
    $secure = Read-Host 'Senha temporaria para ulysses e qmape' -AsSecureString
    $plain = (New-Object System.Net.NetworkCredential '', $secure).Password
    if (-not $plain) { throw 'Senha vazia. Rode de novo com -CentralizarAcesso.' }
    Invoke-Task @('npm', 'run', 'access:centralize:prod') @(@{ name = 'INITIAL_ACCESS_PASSWORD'; value = $plain }) 'criacao dos acessos'
  }
  Write-Host "`nPRONTO. Backend no ar: $tag" -ForegroundColor Green
  Write-Host "Para voltar: aws ecs update-service --cluster $Cluster --service $Service --task-definition $OldTask"
} finally {
  Remove-Item $Work -Recurse -Force -ErrorAction SilentlyContinue
}
