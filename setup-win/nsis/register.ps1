# Run (elevated) by the NSIS installer after the files are in place: lock down
# config.json, open the firewall for P2P, keep the machine awake on AC power,
# then start the agent.
#
# 0.3.5+: the agent runs from the RemoteDeskAgent service (LocalSystem), which
# starts it as SYSTEM in the console session so it can also show and control
# the lock screen, UAC prompts and the sign-in screen after a reboot. If the
# service does not come up, fall back to the old logon task.
param([Parameter(Mandatory = $true)][string]$Dir)
$ErrorActionPreference = 'Stop'
$TaskName = 'RemoteDesk'
$SvcName = 'RemoteDeskAgent'
$agentExe = Join-Path $Dir 'remote-agent.exe'

# The person signed in at the console (also when this runs as SYSTEM during a remote update).
$user = (Get-CimInstance Win32_ComputerSystem).UserName
if (-not $user -and $env:USERNAME -notlike '*$') { $user = "$env:USERDOMAIN\$env:USERNAME" }

# The config holds the token: only SYSTEM and Administrators may read it.
icacls (Join-Path $Dir 'config.json') /inheritance:r /grant:r 'SYSTEM:F' '*S-1-5-32-544:F' | Out-Null

netsh advfirewall firewall delete rule name="RemoteDesk agent" 2>&1 | Out-Null
netsh advfirewall firewall add rule name="RemoteDesk agent" dir=in action=allow program="$agentExe" protocol=UDP enable=yes profile=any | Out-Null

powercfg /change monitor-timeout-ac 0
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0

function Register-LogonTask {
    if (-not $user) { throw 'no console user for the logon task' }
    $action = New-ScheduledTaskAction -Execute $agentExe -WorkingDirectory $Dir
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
        -MultipleInstances IgnoreNew -StartWhenAvailable
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
    # config.json must be readable by that user again.
    icacls (Join-Path $Dir 'config.json') /grant "${user}:R" | Out-Null
    Start-ScheduledTask -TaskName $TaskName
}

function Remove-AgentService {
    if (Get-Service $SvcName -ErrorAction SilentlyContinue) {
        sc.exe stop $SvcName | Out-Null
        Start-Sleep 3
        sc.exe delete $SvcName | Out-Null
    }
    Get-Process remote-agent -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
}

$serviceOk = $false
try {
    if (Get-Service $SvcName -ErrorAction SilentlyContinue) {
        Set-Service $SvcName -StartupType Automatic
    } else {
        New-Service -Name $SvcName -BinaryPathName "`"$agentExe`" -service" -StartupType Automatic `
            -DisplayName 'RemoteDesk Agent' `
            -Description 'RemoteDesk: remote view and control of this PC (including the lock screen).' | Out-Null
    }
    sc.exe failure $SvcName reset= 86400 actions= restart/5000/restart/5000/restart/30000 | Out-Null

    # The old logon task must not start a second agent with the same id.
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue

    $log = Join-Path $Dir 'agent.log'
    $logStart = 0
    if (Test-Path $log) { $logStart = (Get-Item $log).Length }
    Start-Service $SvcName
    # Healthy = the SYSTEM agent it started has reached the relay (agent.log
    # gets "system mode true" then "connected to" after $logStart).
    for ($i = 0; $i -lt 45 -and -not $serviceOk; $i++) {
        Start-Sleep 1
        if ((Get-Service $SvcName).Status -ne 'Running') { continue }
        try {
            $fs = [IO.File]::Open($log, 'Open', 'Read', 'ReadWrite')
            try {
                if ($fs.Length -lt $logStart) { $logStart = 0 } # rotated
                [void]$fs.Seek($logStart, 'Begin')
                $new = (New-Object IO.StreamReader($fs)).ReadToEnd()
            } finally { $fs.Close() }
            $serviceOk = ($new -match 'system mode true') -and ($new -match 'connected to ')
        } catch { }
    }
    if (-not $serviceOk) { throw 'the SYSTEM agent did not connect to the relay within 45 s' }
    Write-Host 'RemoteDesk agent: service RemoteDeskAgent'
} catch {
    Write-Warning "RemoteDesk service: $_ ; falling back to the logon task"
    try { Remove-AgentService } catch { }
    Register-LogonTask
}
