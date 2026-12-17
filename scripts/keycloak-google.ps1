<#
Adds "Sign in with Google" to a running EdgeSync Keycloak, or updates it. The Google client secret is read from a
hidden prompt and goes to Keycloak through standard input: it is never written to a file, a command line or the screen.

Before running this, in Google Cloud Console > APIs & Services > Credentials create an OAuth client of type
"Web application" and add this as an authorised redirect URI (the realm is "edgesync"):
    https://YOUR.DOMAIN/auth/realms/edgesync/broker/google/endpoint
Then:
    .\scripts\keycloak-google.ps1                       # finds the compose "keycloak" container
    .\scripts\keycloak-google.ps1 -Container my-kc      # or name the container yourself
#>
param(
    [string]$Container,
    [string]$Realm = 'edgesync'
)
$ErrorActionPreference = 'Stop'

if (-not $Container) {
    $Container = (podman ps --filter 'label=com.docker.compose.service=keycloak' --format '{{.Names}}' | Select-Object -First 1)
    if (-not $Container) { throw 'No running Keycloak container found. Start it first, or pass -Container <name>.' }
}

function Read-Hidden([string]$Prompt) {
    $s = Read-Host -Prompt $Prompt -AsSecureString
    $c = [System.Net.NetworkCredential]::new('', $s)
    return $c.Password
}

$clientId = (Read-Host -Prompt 'Google client ID (ends in .apps.googleusercontent.com)').Trim()
if ($clientId -notmatch '^[A-Za-z0-9._-]+\.apps\.googleusercontent\.com$') { throw 'That does not look like a Google client ID.' }
$secret = Read-Hidden 'Google client secret (hidden)'
if ($secret.Length -lt 10 -or $secret -match '\s') { throw 'That does not look like a Google client secret.' }

# Runs inside the container. The admin password comes from the container's own environment, so it never leaves it.
$remote = @'
set -eu
K=/opt/keycloak/bin/kcadm.sh
CFG=$(mktemp)
$K config credentials --config "$CFG" --server http://localhost:8080${KC_HTTP_RELATIVE_PATH:-} --realm master --user "${KC_BOOTSTRAP_ADMIN_USERNAME:-admin}" --password "$KC_BOOTSTRAP_ADMIN_PASSWORD" >/dev/null
if $K get identity-provider/instances/google --config "$CFG" -r "$REALM" >/dev/null 2>&1; then
  $K update identity-provider/instances/google --config "$CFG" -r "$REALM" -s enabled=true -s trustEmail=true -s "config.clientId=$CID" -s "config.clientSecret=$CSEC"
  echo updated
else
  $K create identity-provider/instances --config "$CFG" -r "$REALM" -s alias=google -s providerId=google -s displayName=Google -s enabled=true -s trustEmail=true -s storeToken=false -s 'config.defaultScope=openid email profile' -s 'config.syncMode=IMPORT' -s 'config.guiOrder=1' -s "config.clientId=$CID" -s "config.clientSecret=$CSEC"
fi
rm -f "$CFG"
'@
# stdin = client id, secret, then the script itself (so no quoting is needed on the command line; Windows PowerShell 5.1 mangles quotes).
$remote = $remote -replace "`r`n", "`n"
$payload = "$clientId`n$secret`n$remote"
$payload | podman exec -i -e "REALM=$Realm" $Container sh -c 'read -r CID; read -r CSEC; export CID CSEC; exec sh -s'
if ($LASTEXITCODE -ne 0) { throw "Keycloak refused the change (exit $LASTEXITCODE)." }
Write-Host "Google sign-in is on for realm '$Realm'. Open the sign-in page to see the button."
