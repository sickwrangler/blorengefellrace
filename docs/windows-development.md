# Blorenge on Windows x64

Verified against 0dc3a9f. Use a new PowerShell session after following the installation steps below. Adjust the repository path for other clone locations. Run the following PowerShell block to select the tools only in that shell. Close the shell to undo the selection. Use Invoke-RaceNpm for the isolated npm version.

```powershell
Set-Location "$HOME\Documents\blorengefellrace"
$t = "$env:LOCALAPPDATA\BlorengeTools"
$ghBin = (Get-ChildItem "$env:LOCALAPPDATA\Microsoft\WinGet\Packages\GitHub.cli*\bin\gh.exe" | Select-Object -First 1).DirectoryName
$env:Path = "$t\node_modules\node-win-x64\bin;$t\python312;$t\azure\bin;$ghBin;$env:Path;C:\Program Files\Git\usr\bin"
function Invoke-RaceNpm { & node "$env:LOCALAPPDATA\BlorengeTools\node_modules\npm\bin\npm-cli.js" @args }
node -v
Invoke-RaceNpm -v
python3 -V
git status -sb
```

## Recreate on another PC

Install Git for Windows with Credential Manager and patch.exe. Clone sickwrangler/blorengefellrace into $HOME\Documents\blorengefellrace. Start with a working npm.cmd. Run these only for a fresh installation. The Azure ZIP and WinGet versions float. Verified Azure CLI 2.94.1 and gh 2.108.0. Keep the tools directory and its lockfile separate from the site.

```powershell
$t = "$env:LOCALAPPDATA\BlorengeTools"
npm.cmd install --prefix $t node-win-x64@22.24.0 npm@10.9.11 --ignore-scripts --no-audit --no-fund
curl.exe -fsSL https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip -o "$t\python.zip"
Expand-Archive "$t\python.zip" "$t\python312"
Copy-Item "$t\python312\python.exe" "$t\python312\python3.exe"
winget install --id GitHub.cli -e --source winget --scope user
curl.exe -fsSL https://aka.ms/installazurecliwindowszipx64 -o "$t\azure.zip"
Expand-Archive "$t\azure.zip" "$t\azure"
```

Run the session block above after installation. Embedded Python is for the scheduler test. Verify that Get-Command patch.exe resolves to Git for Windows. Stop on any failed check.

## Restore and verify

```powershell
git ls-remote origin refs/heads/main
Invoke-RaceNpm ci --prefix api --ignore-scripts
Invoke-RaceNpm ci --prefix scheduler --ignore-scripts
node scripts/prepare-registration-api.mjs
node scripts/validate-site.mjs
node scripts/validate-registration.mjs
node scripts/validate-route.mjs
node scripts/validate-photos.mjs
node scripts/validate-public-results.mjs
node --test --test-reporter=spec 'tests/*.test.mjs'
node scripts/simulate-registration-production.mjs
node scripts/stage-deployment-artifacts.mjs production-registration
node scripts/stage-registration-production-scheduler.mjs
git status -sb
node scripts/start-registration-phase2.mjs
```

Use http://127.0.0.1:4173/ and /registration/ with synthetic data only. In another initialized shell run node scripts/smoke-site.mjs. Stop the server with Ctrl+C. The ignored .local-registration store persists. Staging creates ignored .deployment files. No deployment is needed. Static pages have no compilation. Use a branch for future changes.

## Optional operator access

If needed, run `gh auth login --web --hostname github.com` and `az.cmd login` in a private terminal. Verify with `gh api user --silent` and `az.cmd account show -o none`. Confirm the intended tenant and subscription privately before any resource checks. Organiser access, Stripe and email access are separate. Never paste tokens into chat. Keep live settings out of the checkout. No secrets are required above.

For development integration only, review docs/operations/environments.md and infrastructure/registration-development/phase3b-provider-setup.md. Check storage account, table, partition, SAS and expiry, test Stripe keys and webhook signing secret, ACS sender and restricted recipients, and Entra roles against approved development configuration. Recover access via approved stores. Avoid copying old credential caches.

Photo rebuilds currently need macOS sips. Preserve the source masters, permissions and credits. Keep authoritative workbooks and approved backups outside the checkout. Validate backup readability and retention before retirement of the old device.

## Compatibility and verification

The API declares Node >=20 and <23. The scheduler requires >=22 and <23. Use Node 22 locally for both. The current production workflow selects Node 20, so a green workflow does not establish scheduler runtime compatibility. Review that pin before changing CI. Use PowerShell 7 and check the reported versions before restoring dependencies. A Windows Store python3 alias alone cannot run the scheduler packaging test.

The initial Windows baseline was 368 passing tests and 60 HTTP checks. Run the HTTP checks against the local source tree, since they include documentation excluded from deployment. Do not run development route preparation on the working tree. Check `git status --short --branch` before and after changes. Work on a branch. A push to main triggers production deployment.

Git, GitHub CLI, Azure Resource Manager, Azure Storage data access and the website organiser role are separate checks. A successful cloud login grants no assurance of data-plane access. Check the selected subscription privately and use resource-group reads to verify scope. Do not use account keys as a fallback. See [local development](local-development.md) and [operations](operations/README.md).
