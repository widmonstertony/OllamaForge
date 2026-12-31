# Standalone local chat endpoint for the Windows CUDA 13 build.
[CmdletBinding()]
param(
    [string]$DataDirectory,
    [ValidateSet(131072,262144)][int]$Context = 131072,
    [ValidateRange(1,65535)][int]$Port = 8084,
    [ValidateRange(0,31)][Nullable[int]]$GpuIndex,
    [switch]$Install,
    [switch]$InstallOnly,
    [switch]$Lazy
)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'Strata-WindowsRuntime.ps1')
if ($env:PROCESSOR_ARCHITECTURE -notin @('AMD64','x64')) { throw 'This CUDA preset requires Windows x64.' }
$ramGiB = (Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB
$hardware = Get-Qwen4CompactHardwareProfile -Gpus @(Read-OllamaForgeNvidiaGpus) -RamGiB $ramGiB -GpuIndex $GpuIndex
if (-not $DataDirectory) { $DataDirectory = Join-Path (Split-Path -Parent $PSScriptRoot) '.runtime/qwen4-compact' }
$root = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($DataDirectory)
$files = Join-Path $root 'files'
$py = Join-Path $root 'control/python/python.exe'
$exe = Join-Path $root 'engine/strata-q4-lite.exe'
$tokenizer = Join-Path $root 'converted/tokenizer'
$weight = 'Qwen4-35B-A3B-Compact-abliterated.strata'
$ple = 'Qwen4-35B-A3B-PLE-Q4.gguf'
$revision = '2ca7518bd9ed7999fc50737d86be3722130be6fd'
$hf = "https://huggingface.co/SC117/Qwen4-35B-A3B-abliterated-Strata/resolve/$revision"
$release = 'https://github.com/Niko1221/Strata/releases/download/v0.2.29'

function Confirm-ArtifactDigest([string]$Path,[string]$Digest) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $inputFile = [IO.File]::OpenRead($Path)
        try { $actual = [BitConverter]::ToString($sha.ComputeHash($inputFile)).Replace('-','') }
        finally { $inputFile.Dispose() }
    } finally { $sha.Dispose() }
    if ($actual -ne $Digest) { throw "Unexpected SHA-256 for $Path" }
}

function Receive-Artifact([string]$Uri,[string]$Path,[string]$Digest) {
    if (Test-Path -LiteralPath $Path) {
        Confirm-ArtifactDigest $Path $Digest
        return
    }
    $null = New-Item -ItemType Directory -Force (Split-Path $Path)
    $partial = "$Path.partial"
    & curl.exe --fail --location --show-error --retry 2 --continue-at - --output $partial $Uri
    if ($LASTEXITCODE) { throw "Download interrupted. Run -Install again to resume $Path" }
    Confirm-ArtifactDigest $partial $Digest
    Move-Item -LiteralPath $partial -Destination $Path
}

function Install-Component([string]$Name,[string]$Archive,[string]$Digest) {
    $target = Join-Path $root $Name
    $marker = Join-Path $target 'ollamaforge-release.sha256'
    if ((Test-Path -LiteralPath $marker) -and (Get-Content -LiteralPath $marker -Raw).Trim() -eq $Digest) { return }
    if (Test-Path -LiteralPath $target) { throw "A different runtime already exists in $target. Choose a separate -DataDirectory." }
    $bundle = Join-Path $root $Archive
    Receive-Artifact "$release/$Archive" $bundle $Digest
    $stage = Join-Path $root ("$Name-" + [guid]::NewGuid().ToString('N'))
    $null = New-Item -ItemType Directory $stage
    & tar.exe -xf $bundle -C $stage
    if ($LASTEXITCODE) { throw "Extraction failed: $stage" }
    [IO.File]::WriteAllText((Join-Path $stage 'ollamaforge-release.sha256'),$Digest)
    Move-Item -LiteralPath $stage -Destination $target
}

if ($Install) {
    $null = New-Item -ItemType Directory -Force $root
    $installLock = [IO.File]::Open((Join-Path $root 'install.lock'),'OpenOrCreate','ReadWrite','None')
    try {
        $sources = [ordered]@{
            $weight = '38360e9a979b538e88f13b9225b635a2db817d5f8a2db7a6fbdb3d6922cb4e3b'
            $ple = '2d98fe1c307fa80497dfc5e10ac47afddee0154a210f420431fe51831cda2c60'
            'tokenizer/tokenizer.json' = 'acfb8b5f1aefe5b6705cb33f4bd82e0525efcd6c26658f26a15397696983262e'
            'tokenizer/chat_template.jinja' = '33d8fe1cbc49b3320af4afe54b00b9cb14dbf26745e2284fa601bbf46eb958e0'
        }
        foreach ($name in $sources.Keys) { Receive-Artifact "$hf/$name" (Join-Path $files $name) $sources[$name] }
        Install-Component 'engine' 'strata-q4-lite-0.1.77-windows-x86_64-cuda-cuda13.tar.gz' '01fadbf3d2e33d00c9a1be936c80a99563525a59e82b1d6fd6141341fc52b808'
        Install-Component 'control' 'strata-control-0.1.78-windows-x86_64.zip' '012ab7bbba0b38a5f1fec7d7a5bf902e6d3828bca35d6c20148a8f5cfc59ec0d'
        $convert = "import sys; sys.path.insert(0,sys.argv[1]); import strata_tokenizer as st; st.extract_hf(sys.argv[2],sys.argv[3],pre='qwen35')"
        & $py -c $convert "$root/control/tools" "$files/tokenizer" "$root/converted"
        if ($LASTEXITCODE) { throw 'Tokenizer conversion failed' }
    } finally { $installLock.Dispose() }
}

foreach ($item in @($py,$exe,"$files/$weight","$files/$ple","$tokenizer/vocab.json")) {
    if (-not (Test-Path -LiteralPath $item -PathType Leaf)) { throw "Missing $item. Run this script with -Install." }
}
if ($InstallOnly) { return }
$config = @{
    # The pack path selects the community weights. Control requires its canonical tier ID.
    model_name='qwen4-35b-a3b-compact'
    arch='qwen4exp_q4_lite'
    backend='cuda'
    tokenizer=$tokenizer
    exe=$exe
    cwd=$root
    # Bind CUDA's device 0 by UUID so nvidia-smi and CUDA enumeration order can differ.
    env=@{CUDA_VISIBLE_DEVICES=$hardware.Gpu.Uuid}
    args=@('--model',"$files/$weight",'--ple-gguf',"$files/$ple",'--max-ctx',"$Context",'--device','0','--kv','int8')
    effort='off'
    mtp=$false
    drafting='off'
}
$prefill = Get-Qwen4CompactPrefill -Context $Context -DataDirectory $root -Hardware $hardware
if ($prefill) { $config.args += @('--chunk',$prefill) }
$cfgPath = Join-Path $root ("compact-$Port-" + [guid]::NewGuid().ToString('N') + '.json')
[IO.File]::WriteAllText($cfgPath,($config | ConvertTo-Json -Depth 3))
$options = @('--engine','strata','--config',$cfgPath,'--host','127.0.0.1','--port',"$Port",'--parallel','1','--idle-unload','300')
if ($Lazy) { $options += '--lazy' }
$env:PYTHONUTF8='1'
try {
    & $py -u "$root/control/serve/server.py" @options
    $result = $LASTEXITCODE
} finally { Remove-Item -LiteralPath $cfgPath -ErrorAction SilentlyContinue }
exit $result
