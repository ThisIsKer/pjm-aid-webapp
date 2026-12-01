# Downloads whisper.cpp (Windows x64 build) and a Whisper model into tools\whisper\ for PJM aid's voice listening.
# Run once (again to add another model):
#   powershell -ExecutionPolicy Bypass -File tools\windows\install-whisper.ps1 [-Model large-v3-turbo-q5_0] [-Build cpu|blas|cuda]
# Models (https://huggingface.co/ggerganov/whisper.cpp): large-v3-turbo-q5_0 (~550 MB, best for it/fr/en),
# small (~470 MB, faster on a slow CPU), base (~140 MB, fastest, weaker). The app uses the newest .bin in models\.
# tools\whisper\ is git-ignored. Nothing runs until you switch listening on in the app.
param(
  [string]$Model = 'large-v3-turbo-q5_0',
  [ValidateSet('cpu', 'blas', 'cuda')][string]$Build = 'cpu'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # Invoke-WebRequest is much faster without the progress bar
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$dir = Join-Path $repo 'tools\whisper'
$bin = Join-Path $dir 'bin'
$models = Join-Path $dir 'models'
New-Item -ItemType Directory -Force -Path $bin, $models | Out-Null

$exe = @('whisper-server.exe', 'server.exe') | ForEach-Object { Join-Path $bin $_ } | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($exe) {
  Write-Host "whisper.cpp already installed: $exe (delete tools\whisper\bin to reinstall)"
} else {
  # Tagged versions (v1.9.x) carry no files: the Windows zips are on the automatic "bNNNN" builds -> newest release that has one
  $releases = Invoke-RestMethod 'https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=20' -Headers @{ 'User-Agent' = 'pjm-aid' }
  $pattern = switch ($Build) { 'cpu' { '^whisper-bin-x64\.zip$' } 'blas' { '^whisper-blas-bin-x64\.zip$' } 'cuda' { '^whisper-(bin-win-cuda-.*-x64|cublas-.*-bin-x64)\.zip$' } }
  $rel = $null; $asset = $null
  foreach ($r in $releases) {
    $asset = $r.assets | Where-Object { $_.name -match $pattern } | Select-Object -First 1
    if ($asset) { $rel = $r; break }
  }
  if (-not $asset) { throw "No '$Build' Windows build in the last 20 whisper.cpp releases: download it from https://github.com/ggml-org/whisper.cpp/releases and unzip it into $bin" }
  Write-Host "Downloading whisper.cpp $($rel.tag_name) ($($asset.name))..."
  $zip = Join-Path $env:TEMP $asset.name
  $tmp = Join-Path $env:TEMP 'pjm-whisper'
  Invoke-WebRequest $asset.browser_download_url -OutFile $zip
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force }
  Expand-Archive $zip -DestinationPath $tmp
  $server = Get-ChildItem $tmp -Recurse -Include 'whisper-server.exe', 'server.exe' | Select-Object -First 1
  if (-not $server) { throw 'whisper-server.exe not found in the archive' }
  Copy-Item (Join-Path $server.DirectoryName '*') $bin -Recurse -Force
  Get-ChildItem $bin -Recurse | Unblock-File
  Remove-Item $zip, $tmp -Recurse -Force
  Write-Host "Installed in $bin"
}

$file = Join-Path $models "ggml-$Model.bin"
if (Test-Path $file) {
  Write-Host "Model already present: $file"
} else {
  Write-Host "Downloading model ggml-$Model.bin (a few hundred MB, takes a while)..."
  Invoke-WebRequest "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-$Model.bin" -OutFile "$file.part"
  Move-Item "$file.part" $file -Force
  Write-Host "Model saved: $file"
}
Write-Host ''
Write-Host 'Done. In PJM aid: Settings -> Voice listening -> On, then click the microphone in the left bar.'
