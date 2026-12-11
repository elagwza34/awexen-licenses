param([Parameter(Mandatory=$true)][string]$PostgresBin)
$ErrorActionPreference='Stop'
$root=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../..'))
$run=Join-Path ([IO.Path]::GetTempPath()) ('pms-central-fixture-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $run | Out-Null
$listener=[Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
$listener.Start();$port=$listener.LocalEndpoint.Port;$listener.Stop()
$data=Join-Path $run 'data'
& (Join-Path $PostgresBin 'initdb.exe') -D $data -U fixture -A trust --encoding=UTF8 --locale=C --no-sync | Out-Null
if($LASTEXITCODE){throw 'initdb failed'}
$startupArguments='-D "{0}" -l "{1}" -o "-h 127.0.0.1 -p {2}" -w -t 30 start' -f $data,(Join-Path $run 'postgres.log'),$port
$start=Start-Process (Join-Path $PostgresBin 'pg_ctl.exe') -ArgumentList $startupArguments -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $run 'start.log') -RedirectStandardError (Join-Path $run 'startup-error.log')
$start.WaitForExit()
if($start.ExitCode){throw 'pg_ctl failed'}
$previousDb=$env:DATABASE_URL
$previousTestDb=$env:PMS_BACKUP_TEST_DATABASE_URL
Push-Location -LiteralPath $root
try {
    $database='pms_backup_test_'+[guid]::NewGuid().ToString('N')
    & (Join-Path $PostgresBin 'createdb.exe') -h 127.0.0.1 -p $port -U fixture $database
    if($LASTEXITCODE){throw 'createdb failed'}
    $env:DATABASE_URL="postgresql://fixture@127.0.0.1:${port}/$database"
    $env:PMS_BACKUP_TEST_DATABASE_URL=$env:DATABASE_URL
    npm.cmd run prisma:deploy
    if($LASTEXITCODE){throw 'Migration deploy failed'}
    node --test test/isolated/cloud-backup-transfer.test.cjs
    if($LASTEXITCODE){throw 'Backup API tests failed'}
} finally {
    $env:DATABASE_URL=$previousDb
    $env:PMS_BACKUP_TEST_DATABASE_URL=$previousTestDb
    Pop-Location
    & (Join-Path $PostgresBin 'pg_ctl.exe') -D $data -w -m fast stop
}
