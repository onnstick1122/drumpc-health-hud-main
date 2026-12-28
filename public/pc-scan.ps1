param(
  [switch]$Stream,
  [int]$IntervalMs = 1500
)

$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

function Get-StartupAppsList {
  $approved = @{}
  $approvedPaths = @(
    'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run',
    'HKLM:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run32'
  )
  foreach ($path in $approvedPaths) {
    try {
      $item = Get-ItemProperty -Path $path -ErrorAction Stop
      foreach ($prop in $item.PSObject.Properties) {
        if ($prop.Name -notmatch '^PS') {
          $bytes = [byte[]]$prop.Value
          $approved[$prop.Name] = if ($bytes.Length -gt 0 -and $bytes[0] -eq 3) { 'Disabled' } else { 'Enabled' }
        }
      }
    } catch {}
  }
  return @(Get-CimInstance Win32_StartupCommand | ForEach-Object {
    [pscustomobject]@{
      Name = $_.Name
      Command = $_.Command
      Location = $_.Location
      User = $_.User
      Status = $(if ($approved.ContainsKey($_.Name)) { $approved[$_.Name] } else { 'Configured' })
    }
  })
}

function Get-TopProcessesList {
  return @(Get-Process | Sort-Object CPU -Descending | Select-Object -First 12 @{
    n = 'name'; e = { $_.ProcessName }
  }, Id, @{
    n = 'cpuSeconds'; e = { if ($_.CPU) { [math]::Round($_.CPU, 1) } else { 0 } }
  }, @{
    n = 'memoryMB'; e = { [math]::Round($_.WorkingSet64 / 1MB) }
  }, @{
    n = 'impact'; e = { if ($_.CPU -gt 90) { 'High' } elseif ($_.CPU -gt 20) { 'Medium' } else { 'Low' } }
  })
}

function Initialize-BundledMonitorLib {
  $scriptDir = $PSScriptRoot
  $candidates = @()
  if ($scriptDir) {
    $candidates += (Join-Path $scriptDir 'LibreHardwareMonitorLib.dll')
    $candidates += (Join-Path $scriptDir 'OpenHardwareMonitorLib.dll')
    $candidates += (Join-Path $scriptDir 'lib\LibreHardwareMonitorLib.dll')
    $candidates += (Join-Path $scriptDir 'lib\OpenHardwareMonitorLib.dll')
    $parent = Split-Path -Parent $scriptDir
    if ($parent) {
      $candidates += (Join-Path $parent 'LibreHardwareMonitorLib.dll')
      $candidates += (Join-Path $parent 'OpenHardwareMonitorLib.dll')
    }
  }
  foreach ($dll in $candidates) {
    if ($dll -and (Test-Path $dll)) {
      try {
        Add-Type -Path $dll -ErrorAction Stop | Out-Null
        if ($dll -match 'LibreHardwareMonitorLib') {
          $comp = New-Object LibreHardwareMonitor.Hardware.Computer
          $comp.IsCpuEnabled = $true
          $comp.Open()
          return $comp
        } else {
          $comp = New-Object OpenHardwareMonitor.Hardware.Computer
          $comp.CPUEnabled = $true
          $comp.Open()
          return $comp
        }
      } catch {
        return $null
      }
    }
  }
  return $null
}

function Read-BundledMonitorCpuTemp($computer) {
  if ($null -eq $computer) { return $null }
  try {
    $priorityPatterns = @(
      'Tctl/Tdie',
      'Core \(Tctl/Tdie\)',
      'CPU Package',
      'Package',
      'Tdie',
      'Tctl',
      'CCD\s*#?1',
      'CPU Core',
      'Core Average',
      'CPU'
    )
    $temps = @()
    foreach ($hw in $computer.Hardware) {
      if ($hw.HardwareType -ne 'Cpu' -and $hw.HardwareType -ne 'CPU') { continue }
      $hw.Update()
      foreach ($s in $hw.Sensors) {
        if (($s.SensorType -eq 'Temperature') -and $null -ne $s.Value -and $s.Value -gt 10 -and $s.Value -lt 120) {
          $temps += $s
        }
      }
    }
    foreach ($pattern in $priorityPatterns) {
      $match = $temps | Where-Object { $_.Name -match $pattern } | Select-Object -First 1
      if ($match) {
        return [int][math]::Round([double]$match.Value, 0)
      }
    }
    return $null
  } catch {
    return $null
  }
}

function Read-MonitorCpuTemp($namespace) {
  try {
    $sensors = @(Get-CimInstance -Namespace $namespace -ClassName Sensor -Filter "SensorType='Temperature'" -ErrorAction Stop)
    if (-not $sensors.Count) { return $null }

    # Prefer AMD Ryzen Tctl/Tdie, CPU Package, CCD, then CPU Core averages.
    $priorityPatterns = @(
      'Tctl/Tdie',
      'Core \(Tctl/Tdie\)',
      'CPU Package',
      'Package',
      'Tdie',
      'Tctl',
      'CCD\s*#?1',
      'CPU Core',
      'Core Average',
      'CPU'
    )
    foreach ($pattern in $priorityPatterns) {
      $match = $sensors | Where-Object { $_.Name -match $pattern -and $null -ne $_.Value -and $_.Value -gt 10 -and $_.Value -lt 120 } | Select-Object -First 1
      if ($match) {
        return [int][math]::Round([double]$match.Value, 0)
      }
    }
    return $null
  } catch {
    return $null
  }
}

function Get-CpuTemperatureC([ref]$thermalSource, [int]$tickIndex, $bundledMonitor) {
  # Re-probe periodically if no source was available (e.g. if user opens LibreHardwareMonitor later)
  if ($thermalSource.Value -eq 'none' -and ($tickIndex % 10 -ne 0)) { return $null }

  $tryOrder = @('dll', 'lhm', 'ohm', 'perf', 'acpi')
  if ($thermalSource.Value -ne 'unknown' -and $thermalSource.Value -ne 'none') {
    $tryOrder = @($thermalSource.Value) + ($tryOrder | Where-Object { $_ -ne $thermalSource.Value })
  }

  foreach ($src in $tryOrder) {
    if ($src -eq 'dll') {
      $t = Read-BundledMonitorCpuTemp $bundledMonitor
      if ($null -ne $t) {
        $thermalSource.Value = 'dll'
        return $t
      }
    } elseif ($src -eq 'lhm') {
      $t = Read-MonitorCpuTemp 'root\LibreHardwareMonitor'
      if ($null -ne $t) {
        $thermalSource.Value = 'lhm'
        return $t
      }
    } elseif ($src -eq 'ohm') {
      $t = Read-MonitorCpuTemp 'root\OpenHardwareMonitor'
      if ($null -ne $t) {
        $thermalSource.Value = 'ohm'
        return $t
      }
    } elseif ($src -eq 'perf') {
      try {
        $zones = @(Get-CimInstance -ClassName Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction Stop)
        $best = $null
        foreach ($z in $zones) {
          $c = $null
          if ($z.HighPrecisionTemperature -and $z.HighPrecisionTemperature -gt 2832) {
            $c = [math]::Round(($z.HighPrecisionTemperature / 10.0) - 273.15, 0)
          } elseif ($z.Temperature -and $z.Temperature -gt 283) {
            $c = [math]::Round($z.Temperature - 273.15, 0)
          }
          if ($null -ne $c -and $c -gt 10 -and $c -lt 120) {
            if ($null -eq $best -or $c -gt $best) { $best = $c }
          }
        }
        if ($null -ne $best) {
          $thermalSource.Value = 'perf'
          return [int]$best
        }
      } catch {}
    } elseif ($src -eq 'acpi') {
      try {
        $zones = @(Get-CimInstance -Namespace root\WMI -ClassName MSAcpi_ThermalZoneTemperature -ErrorAction Stop)
        $best = $null
        foreach ($z in $zones) {
          if ($z.CurrentTemperature -and $z.CurrentTemperature -gt 2832) {
            $c = [math]::Round(($z.CurrentTemperature / 10.0) - 273.15, 0)
            if ($c -gt 10 -and $c -lt 120) {
              if ($null -eq $best -or $c -gt $best) { $best = $c }
            }
          }
        }
        if ($null -ne $best) {
          $thermalSource.Value = 'acpi'
          return [int]$best
        }
      } catch {}
    }
  }

  $thermalSource.Value = 'none'
  return $null
}

function Get-DriveCInfo {
  $disk = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='C:'" | Select-Object -First 1 Size, FreeSpace
  if ($disk -and $disk.Size) {
    return [pscustomobject]@{
      totalGB = [math]::Round(($disk.Size / 1GB), 0)
      usedGB = [math]::Round((($disk.Size - $disk.FreeSpace) / 1GB), 0)
    }
  }
  return $null
}

function Get-StorageSmartHealth {
  try {
    $pd = $null
    try {
      $part = Get-Partition -DriveLetter C -ErrorAction Stop | Select-Object -First 1
      if ($part) {
        $d = $part | Get-Disk -ErrorAction Stop | Select-Object -First 1
        if ($d) {
          $pd = Get-PhysicalDisk -ErrorAction Stop | Where-Object { $_.DeviceId -eq [string]$d.Number -or $_.FriendlyName -eq $d.FriendlyName } | Select-Object -First 1
        }
      }
    } catch {}
    if (-not $pd) {
      $pd = Get-PhysicalDisk -ErrorAction Stop | Select-Object -First 1
    }
    if (-not $pd) { return $null }

    $wear = $null
    $tempC = $null
    try {
      $rel = Get-StorageReliabilityCounter -PhysicalDisk $pd -ErrorAction Stop | Select-Object -First 1
      if ($null -ne $rel) {
        if ($null -ne $rel.Wear -and $rel.Wear -ge 0 -and $rel.Wear -le 100) {
          $wear = [int]$rel.Wear
        }
        if ($null -ne $rel.Temperature -and $rel.Temperature -gt 0 -and $rel.Temperature -lt 110) {
          $tempC = [int]$rel.Temperature
        }
      }
    } catch {}

    $lifePercent = if ($null -ne $wear) { [math]::Max(0, [math]::Min(100, 100 - $wear)) } else { $null }
    return [pscustomobject]@{
      available = $true
      status = if ($pd.HealthStatus) { [string]$pd.HealthStatus } else { 'Unknown' }
      wear = $wear
      lifePercent = $lifePercent
      temperatureC = $tempC
    }
  } catch {
    return $null
  }
}

function Get-DiskIO {
  $io = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk -Filter "Name='_Total'" | Select-Object -First 1 DiskReadBytesPersec, DiskWriteBytesPersec
  if ($null -ne $io) {
    return [pscustomobject]@{
      readMBps = [math]::Round(([double]$io.DiskReadBytesPersec / 1MB), 1)
      writeMBps = [math]::Round(([double]$io.DiskWriteBytesPersec / 1MB), 1)
    }
  }
  return $null
}

if (-not $Stream) {
  $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1 Name, CurrentClockSpeed, NumberOfCores
  $os = Get-CimInstance Win32_OperatingSystem
  $disk = Get-DriveCInfo
  $gpu = $null
  try {
    $row = & nvidia-smi.exe --query-gpu=name,temperature.gpu,utilization.gpu,memory.total,power.draw,clocks.gr --format=csv,noheader,nounits 2>$null | Select-Object -First 1
    if ($row) {
      $parts = @($row -split ',' | ForEach-Object { $_.Trim() })
      $pwr = $null; if ($parts.Count -gt 4 -and $parts[4] -match '^[0-9]+(\.[0-9]+)?$') { $pwr = [math]::Round([double]$parts[4], 1) }
      $clk = $null; if ($parts.Count -gt 5 -and $parts[5] -match '^[0-9]+(\.[0-9]+)?$') { $clk = [int][math]::Round([double]$parts[5], 0) }
      $gpu = [pscustomobject]@{ name=$parts[0]; temperatureC=[int]$parts[1]; utilizationPercent=[int]$parts[2]; memoryGB=[math]::Round(([double]$parts[3] / 1024), 1); powerW=$pwr; clockMHz=$clk; available=$true }
    }
  } catch {}
  if (-not $gpu) {
    $vc = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -and $_.Name -notmatch 'Basic Display' } | Select-Object -First 1 Name, AdapterRAM
    if (-not $vc) { $vc = Get-CimInstance Win32_VideoController | Select-Object -First 1 Name, AdapterRAM }
    if ($vc -and $vc.Name) {
      $vramGB = if ($vc.AdapterRAM -and $vc.AdapterRAM -gt 0) { [math]::Round(($vc.AdapterRAM / 1GB), 1) } else { 0 }
      $gpu = [pscustomobject]@{ name=$vc.Name.Trim(); temperatureC=$null; utilizationPercent=$null; memoryGB=$vramGB; available=$false }
    }
  }
  $osName = if ($os -and $os.Caption) { ($os.Caption -replace '^Microsoft\s+', '').Trim() } else { 'Windows' }
  $thermalSource = 'unknown'
  $bundledMonitor = Initialize-BundledMonitorLib
  $cpuTempC = Get-CpuTemperatureC ([ref]$thermalSource) 0 $bundledMonitor
  if ($null -ne $bundledMonitor) { try { $bundledMonitor.Close() } catch {} }
  $io = Get-DiskIO
  $smart = Get-StorageSmartHealth
  $result = [pscustomobject]@{
    device = $env:COMPUTERNAME
    os = $osName
    cpu = [pscustomobject]@{ name=$cpu.Name; clockGHz=[math]::Round(($cpu.CurrentClockSpeed / 1000), 2); cores=$cpu.NumberOfCores; temperatureC=$cpuTempC }
    memory = [pscustomobject]@{ totalGB=[math]::Round(($os.TotalVisibleMemorySize / 1MB), 1); freeGB=[math]::Round(($os.FreePhysicalMemory / 1MB), 1) }
    driveC = $disk
    diskIO = $io
    storageHealth = $smart
    gpu = $gpu
    processes = Get-TopProcessesList
    startupApps = Get-StartupAppsList
  }
  $result | ConvertTo-Json -Depth 7
  exit 0
}

# --- Persistent Low-Overhead Stream Mode ---
$safeInterval = [math]::Max(1000, [math]::Min(10000, $IntervalMs))
$cpuStatic = Get-CimInstance Win32_Processor | Select-Object -First 1 Name, CurrentClockSpeed, MaxClockSpeed, NumberOfCores
$osStatic = Get-CimInstance Win32_OperatingSystem | Select-Object -First 1 Caption, TotalVisibleMemorySize
$ramStatic = Get-CimInstance Win32_PhysicalMemory | Select-Object -First 1 Speed, SMBIOSMemoryType, ConfiguredClockSpeed
$vc = Get-CimInstance Win32_VideoController | Where-Object { $_.Name -and $_.Name -notmatch 'Basic Display' } | Select-Object -First 1 Name, AdapterRAM
if (-not $vc) { $vc = Get-CimInstance Win32_VideoController | Select-Object -First 1 Name, AdapterRAM }

$baseClockMHz = if ($cpuStatic.MaxClockSpeed) { [double]$cpuStatic.MaxClockSpeed } elseif ($cpuStatic.CurrentClockSpeed) { [double]$cpuStatic.CurrentClockSpeed } else { 0 }
$ramSpeed = if ($ramStatic.ConfiguredClockSpeed) { $ramStatic.ConfiguredClockSpeed } else { $ramStatic.Speed }
$osName = if ($osStatic -and $osStatic.Caption) { ($osStatic.Caption -replace '^Microsoft\s+', '').Trim() } else { 'Windows' }
$gpuFallbackName = if ($vc -and $vc.Name) { $vc.Name.Trim() } else { '' }
$gpuFallbackMemGB = if ($vc -and $vc.AdapterRAM -and $vc.AdapterRAM -gt 0) { [math]::Round(($vc.AdapterRAM / 1GB), 1) } else { 0 }
$hasPerfCounter = $true
$thermalSource = 'unknown'
$bundledMonitor = Initialize-BundledMonitorLib

$meta = [pscustomobject]@{
  type = 'meta'
  sampledAt = (Get-Date).ToUniversalTime().ToString('o')
  device = $env:COMPUTERNAME
  os = $osName
  cpuName = if ($cpuStatic.Name) { $cpuStatic.Name.Trim() } else { '' }
  cpuCores = $cpuStatic.NumberOfCores
  cpuClockGHz = if ($cpuStatic.CurrentClockSpeed) { [math]::Round(($cpuStatic.CurrentClockSpeed / 1000), 2) } else { 0 }
  ramSpeedMTs = $ramSpeed
  ramTypeCode = $ramStatic.SMBIOSMemoryType
  ramTotalVisibleKB = $osStatic.TotalVisibleMemorySize
  gpuName = $gpuFallbackName
  gpuMemoryGB = $gpuFallbackMemGB
  driveC = Get-DriveCInfo
  storageHealth = Get-StorageSmartHealth
  startupApps = Get-StartupAppsList
  processes = Get-TopProcessesList
}
[Console]::Out.WriteLine(($meta | ConvertTo-Json -Compress -Depth 6))
[Console]::Out.Flush()

$tick = 0
$sw = [System.Diagnostics.Stopwatch]::new()

try {
while ($true) {
  $sw.Restart()

  $cpuClockGHz = $null
  if ($hasPerfCounter -and $baseClockMHz -gt 0) {
    try {
      $perf = Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'" -ErrorAction Stop | Select-Object -First 1 PercentProcessorPerformance
      if ($perf -and $perf.PercentProcessorPerformance -gt 0) {
        $cpuClockGHz = [math]::Round((($baseClockMHz * ($perf.PercentProcessorPerformance / 100.0)) / 1000.0), 2)
      }
    } catch {
      $hasPerfCounter = $false
    }
  }
  if ($null -eq $cpuClockGHz -and ($tick % 6 -eq 0)) {
    $cpuNow = Get-CimInstance Win32_Processor | Select-Object -First 1 CurrentClockSpeed
    if ($cpuNow -and $cpuNow.CurrentClockSpeed) {
      $cpuClockGHz = [math]::Round(($cpuNow.CurrentClockSpeed / 1000.0), 2)
    }
  }

  $io = Get-DiskIO
  $cpuTempC = Get-CpuTemperatureC ([ref]$thermalSource) $tick $bundledMonitor

  $payload = [ordered]@{
    type = 'tick'
    sampledAt = (Get-Date).ToUniversalTime().ToString('o')
    cpuClockGHz = $cpuClockGHz
    cpuTempC = $cpuTempC
    thermalSource = $thermalSource
    diskReadMBps = if ($null -ne $io) { $io.readMBps } else { $null }
    diskWriteMBps = if ($null -ne $io) { $io.writeMBps } else { $null }
  }

  if ($tick % 2 -eq 0) {
    $payload.processes = Get-TopProcessesList
  }
  if ($tick -gt 0 -and $tick % 10 -eq 0) {
    $driveC = Get-DriveCInfo
    if ($null -ne $driveC) { $payload.driveC = $driveC }
  }
  if ($tick -gt 0 -and $tick % 20 -eq 0) {
    $smart = Get-StorageSmartHealth
    if ($null -ne $smart) { $payload.storageHealth = $smart }
    $payload.startupApps = Get-StartupAppsList
  }

  try {
    [Console]::Out.WriteLine(([pscustomobject]$payload | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
  } catch {
    break
  }

  $tick += 1
  $sw.Stop()
  $sleepMs = [math]::Max(150, $safeInterval - [int]$sw.ElapsedMilliseconds)
  [System.Threading.Thread]::Sleep($sleepMs)
}
} finally {
  if ($null -ne $bundledMonitor) { try { $bundledMonitor.Close() } catch {} }
}
