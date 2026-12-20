# REAL PLAY Admin Desktop (Windows)

## What it is
- Electron shell in `desktop-admin/` that loads the hosted admin URL (`https://realplay-5cui.onrender.com/admin/`).
- It is not a bundled copy of the admin UI, so UI updates deploy without a new `.exe`.

## Build output
- Installer: `desktop-admin/dist/RealPlay-Admin-Setup.exe` (NSIS, x64)
- Do not put the `.exe` in `downloads/`, the public website, or git.

## Security notes
- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- Navigation allowlist: only `https://realplay-5cui.onrender.com/admin/*`; other URLs open in default browser
- No DevTools in packaged release
- No secrets/passwords stored by the app
- Single-instance lock; window size/position remembered locally

## Windows SmartScreen
- The installer is unsigned, so Windows may show SmartScreen.
- Use "More info" -> "Run anyway" only if you trust this exact file.
- Share only with trusted REAL PLAY admins.

## Rebuild
1. `cd desktop-admin`
2. `npm install`
3. `npm run build`
4. Output: `desktop-admin/dist/RealPlay-Admin-Setup.exe`
