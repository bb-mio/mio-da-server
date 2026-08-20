Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

# Temperature widget for the Surface Go status display.
# Runs ELEVATED (via Scheduled Task, highest privileges) because the
# MSAcpi_ThermalZoneTemperature WMI class requires an elevated token.
# Sized for 100% display scale on the 1920x1200 panel.

$form = New-Object System.Windows.Forms.Form
$form.Text = "Temp"
$form.Size = New-Object System.Drawing.Size(200, 78)
$form.TopMost = $true
$form.FormBorderStyle = 'FixedToolWindow'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(0, 0)
$form.BackColor = [System.Drawing.Color]::Black
$form.ShowInTaskbar = $false

$label = New-Object System.Windows.Forms.Label
$label.Dock = 'Fill'
$label.TextAlign = 'MiddleCenter'
$label.Font = New-Object System.Drawing.Font("Consolas", 18, [System.Drawing.FontStyle]::Bold)
$label.ForeColor = [System.Drawing.Color]::Lime
$label.BackColor = [System.Drawing.Color]::Black
$label.Text = "-- C"
$form.Controls.Add($label)

function Read-TempC {
    # Live source: perf-counter thermal zones (HighPrecisionTemperature = tenths
    # of Kelvin). MSAcpi_ThermalZoneTemperature updates too slowly on the Surface
    # Go (returns a near-constant value), so prefer this and take the hottest zone.
    $zones = Get-CimInstance -ClassName Win32_PerfFormattedData_Counters_ThermalZoneInformation -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -ne "_Total" -and $_.HighPrecisionTemperature -gt 0 }
    $hp = ($zones | Measure-Object -Property HighPrecisionTemperature -Maximum).Maximum
    if ($hp) { return [math]::Round($hp / 10 - 273.15, 1) }
    # Fallback: ACPI thermal zone
    $tz = Get-WmiObject MSAcpi_ThermalZoneTemperature -Namespace root/wmi -ErrorAction Stop | Select-Object -First 1
    return [math]::Round($tz.CurrentTemperature / 10 - 273.15, 1)
}

function Update-Label {
    try {
        $tempC = Read-TempC
        $label.Text = "$tempC C"
        if ($tempC -ge 70) {
            $label.ForeColor = [System.Drawing.Color]::Red
        } elseif ($tempC -ge 55) {
            $label.ForeColor = [System.Drawing.Color]::Yellow
        } else {
            $label.ForeColor = [System.Drawing.Color]::Lime
        }
    } catch {
        $label.Text = "ERR"
        $label.ForeColor = [System.Drawing.Color]::OrangeRed
    }
}

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 5000
$timer.Add_Tick({ Update-Label })

Update-Label
$timer.Start()
$form.Add_FormClosed({ $timer.Stop() })
[System.Windows.Forms.Application]::Run($form)
