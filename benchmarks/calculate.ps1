$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$rawDir = Join-Path $repo 'benchmarks\raw'
$summaryDir = Join-Path $repo 'benchmarks\summaries'
New-Item -ItemType Directory -Force -Path $summaryDir | Out-Null

$results = @()
Get-ChildItem (Join-Path $rawDir 'k6-*-*.json') |
  Where-Object { $_.Name -notlike '*warmup*' } |
  Sort-Object Name |
  ForEach-Object {
    $raw = Get-Content $_.FullName -Raw | ConvertFrom-Json
    if ($_.Name -match '^k6-(round-robin|least-connections)-([0-9]+)\.json$') {
      $strategy = $Matches[1]
      $run = [int]$Matches[2]
      $p95 = [double]$raw.metrics.http_req_duration.'p(95)'
      $failed = [double]$raw.metrics.http_req_failed.value
      $results += [pscustomobject]@{
        strategy = $strategy
        run = $run
        httpReqs = [int]$raw.metrics.http_reqs.count
        httpReqFailedRate = $failed
        httpReqDurationP95Ms = [math]::Round($p95, 2)
        servedBy4001 = [int]$raw.metrics.served_by_4001.count
        servedBy4003 = [int]$raw.metrics.served_by_4003.count
        servedBy4004 = [int]$raw.metrics.served_by_4004.count
        servedBy4005 = [int]$raw.metrics.served_by_4005.count
        servedByOther = [int]$raw.metrics.served_by_other.count
      }
    }
  }

$results | ConvertTo-Json -Depth 5 | Set-Content (Join-Path $summaryDir 'completed-runs.json')

$medians = @()
foreach ($strategy in @('round-robin', 'least-connections')) {
  $strategyResults = @($results | Where-Object strategy -eq $strategy | Sort-Object httpReqDurationP95Ms)
  if ($strategyResults.Count -gt 0) {
    $middle = [math]::Floor($strategyResults.Count / 2)
    $medianP95 = if ($strategyResults.Count % 2 -eq 1) {
      $strategyResults[$middle].httpReqDurationP95Ms
    } else {
      ($strategyResults[$middle - 1].httpReqDurationP95Ms + $strategyResults[$middle].httpReqDurationP95Ms) / 2
    }
    $medians += [pscustomobject]@{
      strategy = $strategy
      completedRuns = $strategyResults.Count
      medianHttpReqDurationP95Ms = [math]::Round($medianP95, 2)
      runs = $strategyResults
    }
  }
}
$medians | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $summaryDir 'completed-medians.json')
$results
