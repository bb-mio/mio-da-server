# Enable unattended auto-login for MyPC so the server + temp widget come back
# after a reboot/power loss. Password is stored in the registry (plaintext) —
# acceptable on this isolated, restricted-account device.
$w = "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon"
Set-ItemProperty -Path $w -Name AutoAdminLogon   -Value "1"                 -Type String
Set-ItemProperty -Path $w -Name DefaultUserName  -Value "MyPC"              -Type String
Set-ItemProperty -Path $w -Name DefaultPassword  -Value "mio-surface-server" -Type String
Set-ItemProperty -Path $w -Name DefaultDomainName -Value $env:COMPUTERNAME  -Type String
# Not one-shot: remove any AutoLogonCount so it persists across every boot.
Remove-ItemProperty -Path $w -Name AutoLogonCount -ErrorAction SilentlyContinue

Write-Output ("AutoAdminLogon   = " + (Get-ItemProperty $w -Name AutoAdminLogon).AutoAdminLogon)
Write-Output ("DefaultUserName  = " + (Get-ItemProperty $w -Name DefaultUserName).DefaultUserName)
Write-Output ("DefaultDomainName= " + (Get-ItemProperty $w -Name DefaultDomainName).DefaultDomainName)
Write-Output ("DefaultPassword set: " + [bool]((Get-ItemProperty $w -Name DefaultPassword -ErrorAction SilentlyContinue).DefaultPassword))
