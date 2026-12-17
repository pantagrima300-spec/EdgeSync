<#
.SYNOPSIS  Makes a bcrypt hash of a password for deploy/dex/config.yaml (staticPasswords[].hash).
.DESCRIPTION
  Asks for the password without showing it and passes it to a throwaway container on standard input, so it never
  appears in a process list or in your shell history. Prints only the hash (safe to put in the config file).
.EXAMPLE   .\scripts\dex-hash.ps1
#>
$secure = Read-Host 'Password to hash' -AsSecureString
$ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr)
    if ($plain.Length -lt 12) { throw 'Use at least 12 characters.' }
    # htpasswd -i reads the password from stdin. Dex wants the $2a$ prefix; htpasswd writes $2y$ (same algorithm).
    $out = $plain | podman run --rm -i docker.io/library/httpd:2-alpine htpasswd -inBC 10 x
    if ($LASTEXITCODE -ne 0 -or -not $out) { throw 'htpasswd failed (is the Podman/Docker machine running?)' }
    ($out.Trim() -replace '^x:', '') -replace '^\$2y\$', '$2a$'
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr)
}
