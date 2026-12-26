$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$summaryDir = Join-Path $repo 'benchmarks\summaries'
New-Item -ItemType Directory -Force -Path $summaryDir | Out-Null

foreach ($strategy in @('round-robin', 'least-connections')) {
  $runs = @()
  for ($run = 1; $run -le 3; $run++) {
    & (Join-Path $PSScriptRoot 'run.ps1') -Strategy $strategy -Run $run -VUs 100 -Duration '30s'
    $path = Join-Path $summaryDir "k6-$strategy-$run.txt"
    $runs += (Get-Content $path -Raw | ConvertFrom-Json)
  }

  $p95Values = @($runs | ForEach-Object { [double]$_.httpReqDurationP95Ms } | Sort-Object)
  $medianP95 = $p95Values[1]
  $median = [pscustomobject]@{
    strategy = $strategy
    runs = $runs
    medianHttpReqDurationP95Ms = [Math]::Round($medianP95, 2)
  }
  $median | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $summaryDir "median-$strategy.json")
  $median | ConvertTo-Json -Depth 8
}
