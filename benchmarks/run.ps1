param(
  [ValidateSet('round-robin', 'least-connections')]
  [string]$Strategy = 'least-connections',
  [ValidateRange(1, 10)]
  [int]$Run = 1,
  [int]$VUs = 100,
  [string]$Duration = '30s'
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$rawDir = Join-Path $repo 'benchmarks\raw'
$summaryDir = Join-Path $repo 'benchmarks\summaries'
New-Item -ItemType Directory -Force -Path $rawDir | Out-Null
New-Item -ItemType Directory -Force -Path $summaryDir | Out-Null

$gatewayUrl = 'http://localhost:3000'
$env:LB_STRATEGY = $Strategy
$env:TEST_RATE_LIMIT_CAPACITY = '10000'
$env:TEST_RATE_LIMIT_REFILL_PER_SECOND = '1000'
$env:MOCK_USER4_DELAY_MS = '750'
$env:REDIS_URL = 'redis://127.0.0.1:6380'
$env:SECRET_KEY = 'phase3-benchmark-secret'
$env:ALLOW_LEGACY_JWT = 'true'
$env:DEMO_ADMIN_USERNAME = 'gateway-admin'
$env:DEMO_ADMIN_PASSWORD = 'gateway-admin-password'
$env:CORS_ALLOWED_ORIGINS = 'http://localhost:3005'

$listeners = Get-NetTCPConnection -State Listen -LocalPort 3000 -ErrorAction SilentlyContinue
foreach ($listener in $listeners) {
  Stop-Process -Id $listener.OwningProcess -Force -ErrorAction SilentlyContinue
  Start-Sleep -Milliseconds 250
}

$gatewayStdout = Join-Path $rawDir "gateway-$Strategy-$Run.stdout.log"
$gatewayStderr = Join-Path $rawDir "gateway-$Strategy-$Run.stderr.log"
$tsNodeBin = Join-Path $repo 'node_modules\ts-node\dist\bin.js'
$gatewayEntry = Join-Path $repo 'backend\server.ts'
$gatewayArguments = "`"$tsNodeBin`" `"$gatewayEntry`""
$gatewayProcess = Start-Process -FilePath 'node.exe' `
  -ArgumentList $gatewayArguments `
  -WorkingDirectory $repo `
  -RedirectStandardOutput $gatewayStdout `
  -RedirectStandardError $gatewayStderr `
  -PassThru

$ready = $false
for ($i = 0; $i -lt 60; $i++) {
  try {
    Invoke-RestMethod -Method Post -Uri "$gatewayUrl/auth/login" -ContentType 'application/json' -TimeoutSec 2 `
      -Body '{"username":"gateway-admin","password":"gateway-admin-password"}' | Out-Null
    $ready = $true
    break
  } catch {
    Start-Sleep -Milliseconds 500
  }
}
if (-not $ready) {
  throw "Gateway did not start for $Strategy"
}

$gatewayListener = Get-NetTCPConnection -State Listen -LocalPort 3000 | Select-Object -First 1
$gatewayPid = $gatewayListener.OwningProcess
$gatewayProcessBefore = Get-Process -Id $gatewayPid
$gatewayCpuBefore = $gatewayProcessBefore.TotalProcessorTime.TotalSeconds
try {
  $gatewayMemoryBefore = $gatewayProcessBefore.WorkingSet64
} catch {
  $gatewayMemoryBefore = 0
}

$login = Invoke-RestMethod -Method Post -Uri "$gatewayUrl/auth/login" -ContentType 'application/json' -Body '{"username":"gateway-admin","password":"gateway-admin-password"}'
$env:LEGACY_JWT = $login.token

$metrics = Invoke-RestMethod -Uri "$gatewayUrl/gateway/metrics" -Headers @{ Authorization = "Bearer $($login.token)" }
$activeStrategy = $metrics.loadBalancerStats.strategy
if ($activeStrategy -ne $Strategy) {
  throw "Active gateway strategy '$activeStrategy' does not match '$Strategy'"
}

Invoke-RestMethod -Method Post -Uri "$gatewayUrl/gateway/routes/update" `
  -Headers @{ Authorization = "Bearer $($login.token)" } `
  -ContentType 'application/json' `
  -Body '{"path":"/api/users/profile","max":10000}' | Out-Null

$warmupFile = Join-Path $rawDir "k6-$Strategy-$Run-warmup.json"
& 'C:\Program Files\k6\k6.exe' run "$repo\k6\least-connections.js" `
  --env GATEWAY_URL=$gatewayUrl `
  --env LEGACY_JWT=$($login.token) `
  --env EXPECTED_STRATEGY=$Strategy `
  --env VUS=$VUs `
  --env DURATION='10s' `
  --summary-export $warmupFile `
  --summary-trend-stats='avg,min,med,p(90),p(95),max'

$rawFile = Join-Path $rawDir "k6-$Strategy-$Run.json"
$summaryFile = Join-Path $summaryDir "k6-$Strategy-$Run.txt"
$k6 = 'C:\Program Files\k6\k6.exe'
if (-not (Test-Path $k6)) {
  throw 'k6 executable not found at C:\Program Files\k6\k6.exe'
}

$started = Get-Date
$runStdout = Join-Path $rawDir "k6-$Strategy-$Run.stdout.log"
$runStderr = Join-Path $rawDir "k6-$Strategy-$Run.stderr.log"
$k6Args = "run `"$repo\k6\least-connections.js`" --env GATEWAY_URL=$gatewayUrl --env LEGACY_JWT=$($login.token) --env EXPECTED_STRATEGY=$Strategy --env VUS=$VUs --env DURATION=$Duration --summary-export `"$rawFile`" --summary-trend-stats=avg,min,med,p(90),p(95),max"
$k6Process = Start-Process -FilePath $k6 -ArgumentList $k6Args -RedirectStandardOutput $runStdout -RedirectStandardError $runStderr -PassThru
$k6CpuBefore = $k6Process.TotalProcessorTime.TotalSeconds
Wait-Process -Id $k6Process.Id
$elapsed = (Get-Date) - $started
$gatewayProcessAfter = Get-Process -Id $gatewayPid
$gatewayCpuSeconds = [Math]::Max(0, $gatewayProcessAfter.TotalProcessorTime.TotalSeconds - $gatewayCpuBefore)
$k6CpuSeconds = [Math]::Max(0, $k6Process.TotalProcessorTime.TotalSeconds - $k6CpuBefore)
try {
  $gatewayMemoryAfter = $gatewayProcessAfter.WorkingSet64
} catch {
  $gatewayMemoryAfter = $gatewayMemoryBefore
}

$raw = Get-Content $rawFile -Raw | ConvertFrom-Json
$p95 = $raw.metrics.http_req_duration.values.'p(95)'
$failed = $raw.metrics.http_req_failed.values.rate
$summary = [pscustomobject]@{
  strategy = $Strategy
  run = $Run
  vus = $VUs
  duration = $Duration
  slowDelayMs = 750
  testRateLimitCapacity = 10000
  testRateLimitRefillPerSecond = 1000
  httpReqs = $raw.metrics.http_reqs.values.count
  httpReqFailedRate = $failed
  httpReqDurationP95Ms = $p95
  activeGatewayStrategy = $activeStrategy
  elapsedSeconds = [Math]::Round($elapsed.TotalSeconds, 3)
  gatewayCpuSecondsDelta = [Math]::Round($gatewayCpuSeconds, 3)
  k6CpuSecondsDelta = [Math]::Round($k6CpuSeconds, 3)
  gatewayWorkingSetBytes = $gatewayMemoryAfter
  gatewayWorkingSetDeltaBytes = $gatewayMemoryAfter - $gatewayMemoryBefore
  replicaCounts = [pscustomobject]@{
    4001 = $raw.metrics.served_by_4001.values.count
    4003 = $raw.metrics.served_by_4003.values.count
    4004 = $raw.metrics.served_by_4004.values.count
    4005 = $raw.metrics.served_by_4005.values.count
    other = $raw.metrics.served_by_other.values.count
  }
}
$summary | ConvertTo-Json -Depth 5 | Set-Content $summaryFile
$summary | ConvertTo-Json -Depth 5

Stop-Process -Id $gatewayPid -Force -ErrorAction SilentlyContinue
