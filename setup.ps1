# Prepares NeuroTwin on a Windows 10 or 11 computer and starts it.
#
#   setup.bat            check the tools, install what is missing, then start
#   setup.bat -NoStart   install only
#   RUN-NEUROTWIN.bat            start (later, for daily use)
#   RUN-NEUROTWIN.bat -Https     start on https://localhost:5173 (the browser shows a warning)
#
# Tools are downloaded from their official sites in a fixed version and checked by their SHA-256 hash.
# They go to %USERPROFILE%\.project-tools and change nothing else on the computer. No administrator is needed unless the
# Microsoft Visual C++ runtime is missing: then Windows asks for permission once.
# Finished steps are skipped, so setup.bat can be run again after an interruption.
param([switch]$NoStart, [switch]$Start, [switch]$Https)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$tools = if ($env:PROJECT_TOOLS) { $env:PROJECT_TOOLS } else { Join-Path $env:USERPROFILE '.project-tools' }
$data = if ($env:PROJECT_DATA) { $env:PROJECT_DATA } else { Join-Path $env:USERPROFILE '.neurotwin' }
$downloads = Join-Path $tools 'downloads'

function Write-Step($text) { Write-Host "`n$text" -ForegroundColor Cyan }
function Write-Done($text) { Write-Host "  OK  $text" -ForegroundColor Green }

function Get-Download($name, $url, $file, $hash, $signer) {
    # Continues after an interruption, and accepts a file only with the right hash or signature.
    New-Item -ItemType Directory -Force -Path $downloads | Out-Null
    $target = Join-Path $downloads $file
    foreach ($try in 1..6) {
        if (-not (Test-Path -LiteralPath $target)) {
            Write-Host "  Downloading $name ..."
            & "$env:WINDIR\System32\curl.exe" -f -L -C - --connect-timeout 30 --progress-bar -o "$target.part" $url
            if ($LASTEXITCODE -ne 0) {
                if ($LASTEXITCODE -in 22, 33 -and (Test-Path -LiteralPath "$target.part")) { Remove-Item -LiteralPath "$target.part" }
                Write-Host "  The download stopped (curl code $LASTEXITCODE). Trying again ..."
                Start-Sleep -Seconds 3
                continue
            }
            Move-Item -LiteralPath "$target.part" -Destination $target
        }
        if ($hash) { $good = (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash -eq $hash }
        else {
            $signature = Get-AuthenticodeSignature -LiteralPath $target
            $good = $signature.Status -eq 'Valid' -and $signature.SignerCertificate.Subject -match "(^|, )O=`"?$([regex]::Escape($signer))"
        }
        if ($good) { return $target }
        Remove-Item -LiteralPath $target
        Write-Host '  The file was damaged. Trying again ...'
    }
    throw "$name could not be downloaded. Check the internet connection and run setup.bat again."
}

function Expand-Package($archive, $folder, $inside, $only) {
    # Unpacks beside the final place first, so an interrupted run never leaves half a program behind.
    $temporary = "$folder.unpacking"
    if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $temporary | Out-Null
    & "$env:WINDIR\System32\tar.exe" -xf $archive -C $temporary $(if ($only) { $only })
    if ($LASTEXITCODE -ne 0) { throw "$archive could not be unpacked. Is the disk full?" }
    Move-Item -LiteralPath (Join-Path $temporary $inside) -Destination $folder
    Remove-Item -LiteralPath $temporary -Recurse -Force
    Remove-Item -LiteralPath $archive
}

function Get-Answer($file, $arguments) {
    # What a program prints, or nothing if it is missing or fails.
    $ErrorActionPreference = 'SilentlyContinue'
    $found = Get-Command $file | Select-Object -First 1
    if (-not $found) { return }
    $answer = & $found.Source @arguments 2>$null
    if ($LASTEXITCODE -eq 0) { return "$answer".Trim() }
}

function Use-Node {
    # The installed Node.js if it is new enough, otherwise a copy for these projects.
    $version = Get-Answer 'node.exe' @('-p', 'process.versions.node')
    $good = $version -and [version]$version -ge [version]'22.18.0' -and (Get-Command npm.cmd -ErrorAction SilentlyContinue)
    if (-not $good) {
        if ($version) { Write-Host "  Node.js $version is on this computer, but 22.18 or newer is needed. It stays as it is." }
        $own = Join-Path $tools 'node-26.15.1'
        if (-not (Test-Path -LiteralPath "$own\node.exe")) {
            $file = 'node-v26.15.1-win-x64'
            Expand-Package (Get-Download 'Node.js 26.15.1 (40 MB)' "https://nodejs.org/dist/v26.15.1/$file.zip" "$file.zip" 'D2547F11D5F9B9D227C73AE32CE7C47EA9ACFDF1FE77421268909C5E0C37DE1E') $own $file
        }
        $env:Path = "$own;$env:Path"
        $version = '26.15.1'
    }
    Write-Done "Node.js $version"
}

function Use-Python($wanted) {
    # The first "python" on the path if its version fits, otherwise a copy for these projects.
    $files = @{
        '3.11.9'  = '9283876D58C017E0E846F95B490DA3BCA0FC0A6EE1134B2870677CFB7EEC3C67'
        '3.12.10' = '0EB85C2DFCCCCF1B17352DE4C397F69194035B7D37149EACC16F1147D93DE3B8'
    }
    $version = Get-Answer 'python.exe' @('-c', "import sys,struct;print('%d.%d.%d' % sys.version_info[:3] if struct.calcsize('P') == 8 else '32-bit')")
    if (-not ($version -match $wanted.fits)) {
        $exact = $wanted.version
        $own = Join-Path $tools "python-$exact"
        if (-not (Test-Path -LiteralPath "$own\python.exe")) {
            Expand-Package (Get-Download "Python $exact (15 MB)" "https://api.nuget.org/v3-flatcontainer/python/$exact/python.$exact.nupkg" "python-$exact.zip" $files[$exact]) $own 'tools'
        }
        $env:Path = "$own;$env:Path"
        $version = $exact
    }
    Write-Done "Python $version"
}

function Use-VisualCpp {
    # Compiled packages and MongoDB need Microsoft's C++ runtime. Most computers have it already.
    $missing = 'vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll' | Where-Object { -not (Test-Path "$env:WINDIR\System32\$_") }
    if ($missing) {
        $installer = Get-Download 'Microsoft Visual C++ runtime (25 MB)' 'https://aka.ms/vs/17/release/vc_redist.x64.exe' 'vc_redist.x64.exe' $null 'Microsoft Corporation'
        Write-Host '  Windows now asks for permission to install the Microsoft Visual C++ runtime. Choose Yes.'
        $process = Start-Process -FilePath $installer -ArgumentList '/install /passive /norestart' -PassThru -Wait
        if ($process.ExitCode -notin 0, 1638, 3010) { throw "The Microsoft Visual C++ runtime was not installed (code $($process.ExitCode))." }
    }
    Write-Done 'Microsoft Visual C++ runtime'
}

function Use-MongoDB {
    $script:mongod = Join-Path $tools 'mongodb-8.0.40\bin\mongod.exe'
    if (-not (Test-Path -LiteralPath $mongod)) {
        $file = 'mongodb-windows-x86_64-8.0.40'
        $archive = Get-Download 'MongoDB 8.0.40 (810 MB)' "https://fastdl.mongodb.org/windows/$file.zip" "$file.zip" '24F564E8287FFDE78BF7504452CA077F81E3F9F80412FAC52B278691DA9B2720'
        # Only the server program is needed from the package.
        Expand-Package $archive (Join-Path $tools 'mongodb-8.0.40') 'mongodb-win32-x86_64-windows-8.0.40' '*/bin/mongod.exe'
    }
    Write-Done 'MongoDB 8.0.40'
}

function Start-MongoDB($folder, $port, $more) {
    # A private database for this project. Its data stays in the folder given here.
    if (Test-Port $port) { return }
    New-Item -ItemType Directory -Force -Path "$folder\db" | Out-Null
    $arguments = "--dbpath `"$folder\db`" --logpath `"$folder\mongod.log`" --port $port --bind_ip 127.0.0.1 $more"
    $script:database = Start-Process -FilePath $mongod -ArgumentList $arguments -NoNewWindow -PassThru
    $null = $database.Handle
    foreach ($try in 1..150) {
        if (Test-Port $port) { return }
        if ($database.HasExited) { break }
        Start-Sleep -Milliseconds 400
    }
    throw "MongoDB did not start. See $folder\mongod.log"
}

function Stop-MongoDB {
    if ($script:database -and -not $database.HasExited) { Stop-Process -Id $database.Id; $database.WaitForExit() }
}

function Test-Port($port) {
    $client = New-Object Net.Sockets.TcpClient
    try { $client.Connect('localhost', $port); return $true } catch { return $false } finally { $client.Close() }
}

function Assert-Stopped($port) {
    if (Test-Port $port) { throw "Something already runs on port $port. If it is NeuroTwin, use http://localhost:$port or close its window first." }
}

function Invoke-Checked($what, $command) {
    # The program's own output is shown. Out-Host keeps it out of a function's result.
    & $command | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "$what did not finish. The reason is above. If it is about the network, check the internet and run setup.bat again." }
}

function Install-Packages($folder) {
    # Exact versions from package-lock.json. Skipped when they are already there.
    $wanted = (Get-FileHash -LiteralPath (Join-Path $folder 'package-lock.json')).Hash
    $mark = Join-Path $folder 'node_modules\.setup-done'
    if ((Test-Path -LiteralPath $mark) -and (Get-Content -LiteralPath $mark -TotalCount 1) -eq $wanted) { return }
    Push-Location -LiteralPath $folder
    try { Invoke-Checked 'Installing the packages' { npm.cmd ci --no-audit --no-fund } } finally { Pop-Location }
    Set-Content -LiteralPath $mark -Value $wanted -Encoding ASCII
}

$address = 'mongodb://127.0.0.1:27118/neurotwin'

function Use-Tools {
    Use-Node
    Use-Python @{ version = '3.11.9'; fits = '^3\.11\.' }
    Use-VisualCpp
    Use-MongoDB
}

function Test-Ready {
    return (Test-Path -LiteralPath (Join-Path $root 'server\.env')) -and (Test-Path -LiteralPath (Join-Path $root 'services\ml\.venv\.neurotwin-requirements-sha256'))
}

function Install-Project {
    # TensorFlow has very long file names, and Windows stops at 260 letters.
    if ($root.Length -gt 90) { throw "The folder path is too long for TensorFlow. Move the project to a short place such as C:\neurotwin and run setup.bat again." }
    Assert-Stopped 5173
    $settings = Join-Path $root 'server\.env'
    if (-not (Test-Path -LiteralPath $settings)) {
        $bytes = New-Object byte[] 32
        [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
        $secret = -join ($bytes | ForEach-Object { $_.ToString('x2') })
        $lines = Get-Content -LiteralPath "$settings.example" | ForEach-Object { $_ -replace '^MONGODB_URI=.*', "MONGODB_URI=$address" -replace '^JWT_SECRET=.*', "JWT_SECRET=$secret" }
        [IO.File]::WriteAllLines($settings, [string[]]$lines)
        Write-Done 'Created server\.env with a random secret'
    }
    Write-Step 'Packages'
    Install-Packages (Join-Path $root 'server')
    Install-Packages (Join-Path $root 'client')
    Invoke-Checked 'The setup' { node.exe scripts/setup.mjs }
}

function Start-Project {
    Assert-Stopped 5173
    # Another address in server\.env means the person has their own MongoDB.
    if ((Get-Content -LiteralPath (Join-Path $root 'server\.env') -Raw) -match [regex]::Escape($address)) {
        Start-MongoDB $data 27118 ''
        $env:MONGODB_URI = $address
    }
    [string[]]$options = @(if ($Https) { '--https' })
    Invoke-Checked 'NeuroTwin' { node.exe scripts/dev-all.mjs @options }
}

try {
    if (-not [Environment]::Is64BitOperatingSystem) { throw 'A 64-bit Windows is needed.' }
    if (-not (Test-Path "$env:WINDIR\System32\curl.exe")) { throw 'Windows 10 version 1803 or newer is needed.' }
    # Windows marks files from a downloaded ZIP and asks about each one. The person started this, so clear that here.
    Get-ChildItem -LiteralPath $root -File | Unblock-File
    if (-not $Start) {
        Write-Host 'NeuroTwin setup' -ForegroundColor White
        Write-Host 'The first time needs internet. It downloads about 1.5 GB, so it can take 15 to 60 minutes.'
        $free = [math]::Round((New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($root))).AvailableFreeSpace / 1GB, 1)
        if ($free -lt 8) { throw "This drive has $free GB free. About 8 GB is needed." }
    }
    Write-Step 'Tools'
    Use-Tools
    if (-not $Start) {
        Install-Project
        Write-Host "`nSetup is complete. Next time, double-click RUN-NEUROTWIN.bat." -ForegroundColor Green
    }
    elseif (-not (Test-Ready)) { throw 'Run setup.bat first.' }
    if (-not $NoStart) { Write-Step 'Starting NeuroTwin'; Start-Project }
    exit 0
}
catch {
    Write-Host "`n$($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
finally { Stop-MongoDB }
