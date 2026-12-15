<#
.SYNOPSIS  Checks that a REAL Supabase project's sign-in tokens work with this relay. Run it in YOUR terminal.
.DESCRIPTION
  Signs in as one test user, inspects the token (algorithm, issuer, audience, lifetime), starts a local relay
  (throwaway Postgres from scripts\dev-db.ps1) configured for your project, and checks that the relay accepts the
  real token and refuses a tampered token and a wrong issuer. Prints PASS/FAIL lines only: it never prints the
  token, the password or any key, and writes nothing to disk except the temporary relay logs.

  Set these in the SAME PowerShell window first (never paste them anywhere else):
    $env:SUPABASE_URL      = 'https://<project-ref>.supabase.co'
    $env:SUPABASE_ANON_KEY = '<the public anon key>'
    $env:TEST_EMAIL        = '<test user email>'
    $env:TEST_PASSWORD     = '<test user password>'      # optional: you are prompted (hidden) if unset
  and ONLY if your project signs tokens with a shared secret (the script tells you if it needs this):
    $env:EDGESYNC_JWT_SECRET = '<the project JWT secret>'
.EXAMPLE   .\scripts\dev-db.ps1 start ; .\scripts\verify-supabase.ps1
#>
param([int]$Port = 18082)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $env:TEMP 'edgesync-verify'
New-Item -ItemType Directory -Force $work | Out-Null
$script:fails = 0
$script:relay = $null
$script:wsId = $null
$dsn = 'postgres://postgres:edgesync_test@127.0.0.1:55432/edgesync_test?sslmode=disable'

function Check([string]$name, [bool]$ok, [string]$detail = '') {
    if ($ok) { Write-Host ("  PASS  {0}" -f $name) -ForegroundColor Green }
    else { Write-Host ("  FAIL  {0}" -f $name) -ForegroundColor Red; $script:fails++ }
    if ($detail) { Write-Host ("        {0}" -f $detail) }
}
function Fatal([string]$msg) { Write-Host "  STOP  $msg" -ForegroundColor Red; $script:fails++; Finish }

function Http([string]$method, [string]$uri, [hashtable]$headers = @{}, $body = $null) {
    # Returns @{ status; text }. Never throws for HTTP error statuses.
    try {
        $p = @{ Method = $method; Uri = $uri; Headers = $headers; UseBasicParsing = $true; TimeoutSec = 20 }
        if ($null -ne $body) { $p.Body = $body; $p.ContentType = 'application/json' }
        $r = Invoke-WebRequest @p
        return @{ status = [int]$r.StatusCode; text = [string]$r.Content }
    } catch {
        $resp = $_.Exception.Response
        if ($resp) {
            $text = if ($_.ErrorDetails -and $_.ErrorDetails.Message) { [string]$_.ErrorDetails.Message } else { try { (New-Object IO.StreamReader($resp.GetResponseStream())).ReadToEnd() } catch { '' } }
            return @{ status = [int]$resp.StatusCode; text = $text }
        }
        return @{ status = 0; text = $_.Exception.Message }
    }
}
function Safe-Error([string]$text) {
    # Show only well-known, non-secret fields of an error body.
    try { $j = $text | ConvertFrom-Json; ($j.error_code, $j.msg, $j.error_description, $j.message | Where-Object { $_ }) -join ' / ' } catch { '' }
}
function Decode-Part([string]$part) {
    $s = $part.Replace('-', '+').Replace('_', '/'); switch ($s.Length % 4) { 2 { $s += '==' } 3 { $s += '=' } }
    [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($s)) | ConvertFrom-Json
}
function Start-Relay([string]$issuer, [string]$jwks) {
    $args = @('-addr', "127.0.0.1:$Port", '-log-level', 'warn', '-migrate', '-jwt-issuer', $issuer)
    if ($jwks) { $args += @('-jwks-url', $jwks) }
    $env:EDGESYNC_DATABASE_URL = $dsn
    $saved = $env:EDGESYNC_JWT_SECRET
    if ($jwks) { Remove-Item Env:EDGESYNC_JWT_SECRET -ErrorAction SilentlyContinue }   # asymmetric mode: no shared secret
    try {
        $script:relay = Start-Process -FilePath "$work\relay.exe" -ArgumentList $args -PassThru -NoNewWindow `
            -RedirectStandardOutput "$work\relay.out.log" -RedirectStandardError "$work\relay.err.log"
    } finally {
        Remove-Item Env:EDGESYNC_DATABASE_URL -ErrorAction SilentlyContinue
        if ($saved) { $env:EDGESYNC_JWT_SECRET = $saved }
    }
    for ($i = 0; $i -lt 40; $i++) {
        if ($script:relay.HasExited) { return $false }
        if ((Http 'GET' "http://127.0.0.1:$Port/healthz").status -eq 200) { return $true }
        Start-Sleep -Milliseconds 300
    }
    return $false
}
function Stop-Relay {
    if ($script:relay) {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($script:relay.Id)" -ErrorAction SilentlyContinue
        if ($p -and $p.ExecutablePath -eq "$work\relay.exe") { Stop-Process -Id $script:relay.Id -Force; Start-Sleep -Milliseconds 300 }
        $script:relay = $null
    }
}
function Finish {
    Stop-Relay
    if ($script:wsId) {
        $env:MSYS_NO_PATHCONV = '1'
        podman exec edgesync-test-pg psql -U postgres -d edgesync_test -tA -c "delete from workspaces where id = '$($script:wsId)'" 2>$null | Out-Null
    }
    Write-Host ''
    if ($script:fails -eq 0) { Write-Host 'ALL CHECKS PASSED' -ForegroundColor Green; exit 0 }
    Write-Host "$($script:fails) CHECK(S) FAILED. Paste this output (it contains no secrets) when asking for help." -ForegroundColor Red
    exit 1
}

# ---------------------------------------------------------------- 1. inputs
Write-Host '1. Inputs (names only; values are never printed)'
foreach ($n in 'SUPABASE_URL', 'SUPABASE_ANON_KEY', 'TEST_EMAIL') {
    if (-not [Environment]::GetEnvironmentVariable($n)) { Fatal "environment variable $n is not set (see the help at the top of this script)" }
}
$url = $env:SUPABASE_URL.Trim().TrimEnd('/')
$isLoopback = $url -match '^http://(127\.0\.0\.1|localhost)(:\d+)?$'
if ($url -notmatch '^https://' -and -not $isLoopback) { Fatal 'SUPABASE_URL must be https:// (http is accepted only for a local test issuer)' }
$issuer = "$url/auth/v1"
$password = $env:TEST_PASSWORD
if (-not $password) {
    $sec = Read-Host 'Test user password (hidden)' -AsSecureString
    $password = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec))
}
Check 'project URL, anon key and test email are set' $true "issuer the relay will require: $issuer"

# ---------------------------------------------------------------- 2. sign in
Write-Host '2. Sign-in against the project'
$body = @{ email = $env:TEST_EMAIL; password = $password } | ConvertTo-Json -Compress
$r = Http 'POST' "$url/auth/v1/token?grant_type=password" @{ apikey = $env:SUPABASE_ANON_KEY } $body
$password = $null
if ($r.status -ne 200) { Fatal ("sign-in failed: HTTP {0} {1}" -f $r.status, (Safe-Error $r.text)) }
$token = ($r.text | ConvertFrom-Json).access_token
Check 'sign-in returned an access token' ([bool]$token)
$parts = $token.Split('.')
if ($parts.Count -ne 3) { Fatal 'the access token is not a 3-part JWT' }
$h = Decode-Part $parts[0]; $c = Decode-Part $parts[1]
$left = [int64]$c.exp - [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
Write-Host ("        header: alg={0} kid={1}   claims: iss={2} aud={3} role={4} sub={5}... lifetime left={6}s" -f $h.alg, $h.kid, $c.iss, $c.aud, $c.role, ([string]$c.sub).Substring(0, [Math]::Min(8, ([string]$c.sub).Length)), $left)
Check "algorithm is one the relay supports (HS256, RS256 or ES256)" (@('HS256', 'RS256', 'ES256') -contains $h.alg) "alg=$($h.alg)"
Check 'issuer equals <project url>/auth/v1 exactly' ($c.iss -eq $issuer) "token iss=$($c.iss)  expected=$issuer"
Check "audience is 'authenticated'" ($c.aud -eq 'authenticated' -or ($c.aud -is [array] -and $c.aud -contains 'authenticated')) "aud=$($c.aud)"
Check 'subject (user id) is present' ([bool]$c.sub)
Check 'token lives at least 5 minutes' ($left -ge 300) "lifetime left: ${left}s (a shorter lifetime makes the 4401 reconnect path run constantly)"

# ---------------------------------------------------------------- 3. key source
Write-Host '3. How the relay will verify this token'
$jwks = $null
if ($h.alg -like 'HS*') {
    if (-not $env:EDGESYNC_JWT_SECRET) { Fatal 'this project signs with a shared secret (HS256). Set $env:EDGESYNC_JWT_SECRET to the project JWT secret in this window and run again.' }
    Check 'HS256: shared secret present in EDGESYNC_JWT_SECRET (value not shown)' $true
} else {
    $jwksUrl = "$issuer/.well-known/jwks.json"
    $j = Http 'GET' $jwksUrl @{ apikey = $env:SUPABASE_ANON_KEY }
    Check "JWKS endpoint answers ($jwksUrl)" ($j.status -eq 200) "HTTP $($j.status)"
    if ($j.status -ne 200) { Fatal 'cannot fetch the project signing keys, so the relay could not verify tokens' }
    $keys = ($j.text | ConvertFrom-Json).keys
    $match = @($keys | Where-Object { $_.kid -eq $h.kid })
    Check 'the token kid is present in the JWKS' ($match.Count -eq 1) "keys in set: $(@($keys).Count); token kid: $($h.kid)"
    if ($match.Count -eq 1) { Check 'key type fits the algorithm' ((($h.alg -eq 'ES256') -and $match[0].kty -eq 'EC' -and $match[0].crv -eq 'P-256') -or (($h.alg -eq 'RS256') -and $match[0].kty -eq 'RSA')) "kty=$($match[0].kty) crv=$($match[0].crv)" }
    $jwks = $jwksUrl
}

# ---------------------------------------------------------------- 4. relay
Write-Host '4. Local relay (throwaway Postgres) with your project settings'
$env:MSYS_NO_PATHCONV = '1'
$ready = podman exec edgesync-test-pg pg_isready -h 127.0.0.1 -U postgres -d edgesync_test 2>$null
if ($LASTEXITCODE -ne 0) { Fatal 'the throwaway database is not running: .\scripts\dev-db.ps1 start' }
Push-Location (Join-Path $root 'server'); go build -o "$work\relay.exe" ./cmd/relay; Pop-Location
if (-not (Start-Relay $issuer $jwks)) { Fatal ("the relay did not start. Log: " + ((Get-Content "$work\relay.err.log" -ErrorAction SilentlyContinue | Select-Object -Last 3) -join ' | ')) }
Check 'relay started with authentication on' ((Http 'GET' "http://127.0.0.1:$Port/healthz").text -match '"auth":"on"')
$base = "http://127.0.0.1:$Port"
$auth = @{ Authorization = "Bearer $token" }

Check 'no token -> 401' ((Http 'GET' "$base/api/workspaces").status -eq 401)
$list = Http 'GET' "$base/api/workspaces" $auth
Check 'REAL token accepted: GET /api/workspaces -> 200' ($list.status -eq 200) "HTTP $($list.status)"
if ($list.status -ne 200) { Write-Host ("        relay log: " + ((Get-Content "$work\relay.err.log" -ErrorAction SilentlyContinue | Select-Object -Last 3) -join ' | ')) }
$made = Http 'POST' "$base/api/workspaces" $auth '{"title":"verify-supabase"}'
$ws = $null; try { $ws = $made.text | ConvertFrom-Json } catch {}
Check 'create workspace -> 201, caller is owner' ($made.status -eq 201 -and $ws.role -eq 'owner') "HTTP $($made.status)"
if ($ws) { $script:wsId = $ws.id }
if ($ws) {
    $again = (Http 'GET' "$base/api/workspaces" $auth).text | ConvertFrom-Json
    Check 'the new workspace is listed for that user' (@($again.workspaces | Where-Object { $_.id -eq $ws.id }).Count -eq 1)
    Check 'WebSocket upgrade authorised (426 = passed auth, plain GET cannot upgrade)' ((Http 'GET' "$base/ws/$($ws.id)?token=$token").status -eq 426)
    $env:EDGESYNC_VERIFY_TOKEN = $token
    $out = & node (Join-Path $PSScriptRoot 'verify-ws.mjs') "ws://127.0.0.1:$Port" $ws.id 2>&1
    Remove-Item Env:EDGESYNC_VERIFY_TOKEN -ErrorAction SilentlyContinue
    Check 'a real WebSocket client syncs with the real token' ($LASTEXITCODE -eq 0) (($out | Out-String).Trim())
}
# a flipped character in the middle of the signature (the last character only carries padding bits and would not count)
$sig = $parts[2]; $i = [int]($sig.Length / 2)
$flip = if ($sig[$i] -eq 'A') { 'B' } else { 'A' }
$tampered = "$($parts[0]).$($parts[1]).$($sig.Substring(0, $i))$flip$($sig.Substring($i + 1))"
Check 'tampered signature -> 401' ((Http 'GET' "$base/api/workspaces" @{ Authorization = "Bearer $tampered" }).status -eq 401)

Stop-Relay
Write-Host '5. Wrong issuer must be refused (same real token, relay told to expect another issuer)'
if (-not (Start-Relay 'https://wrong.example/auth/v1' $jwks)) { Fatal 'second relay did not start' }
Check 'real token + wrong issuer configured -> 401' ((Http 'GET' "http://127.0.0.1:$Port/api/workspaces" $auth).status -eq 401)

Finish
