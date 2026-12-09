# 把 GitHub 公开仓库抓成静态快照，供首页读取（不依赖 Node）
# 用法：pwsh -NoProfile -File scripts/update-repos.ps1
$ErrorActionPreference = 'Stop'

$user = 'JimmyXiao2026'
$out = Join-Path $PSScriptRoot '..\assets\repos.json'

$headers = @{ 'User-Agent' = 'repo-snapshot'; 'Accept' = 'application/vnd.github+json' }
if ($env:GITHUB_TOKEN) { $headers['Authorization'] = "Bearer $($env:GITHUB_TOKEN)" }

$api = "https://api.github.com/users/$user/repos?sort=updated&per_page=100&type=owner"
$list = Invoke-RestMethod -Uri $api -Headers $headers -TimeoutSec 30

$keep = @('id', 'name', 'full_name', 'html_url', 'description', 'language',
  'stargazers_count', 'forks_count', 'updated_at', 'pushed_at', 'topics', 'fork', 'archived')

$rows = foreach ($r in $list) {
    if ($r.fork -or $r.name -eq 'JimmyXiao2026.github.io' -or $r.name -eq $user) { continue }
    $o = [ordered]@{}
    foreach ($k in $keep) {
        if ($r.PSObject.Properties.Name -contains $k) { $o[$k] = $r.$k }
    }
    [pscustomobject]$o
}

$rows = @($rows)
$json = ConvertTo-Json -InputObject $rows -Depth 5
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Resolve-Path $out), $json + "`n", $utf8)
"写入 $($rows.Count) 个仓库 -> assets/repos.json"