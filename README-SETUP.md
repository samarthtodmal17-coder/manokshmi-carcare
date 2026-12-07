# Manokshmi CarCare — desktop app (Tauri v2, Windows)

Car wash / detailing / repair shop management. Data lives in one SQLite file
(`%APPDATA%\in.manokshmitechnologies.carcare\carcare.db`). Backups go to
`Documents\Manokshmi CarCare Backups`, exports to `Documents\Manokshmi CarCare Exports`.

- Product id for licences: `manokshmi-carcare`
- Licence server: https://licensing-platform.pages.dev (the app only sends key, product id, PC id, version)
- Never edit `src-tauri/migrations/0001_init.sql`. A database change = a NEW file `0002_*.sql` + a new `Migration` entry in `src-tauri/src/main.rs`.
- The version must be identical in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json` and `APP_VERSION` in `www/tauri-integration.js` (`npm test` checks this).

## One-time setup (first release only)
1. GitHub → New repository → name `manokshmi-carcare` (account `samarthtodmal17-coder`), Private, no README.
2. Repo → Settings → Secrets and variables → Actions → New repository secret. Add two secrets:
   - `TAURI_SIGNING_PRIVATE_KEY` — the contents of the SAME signing key file you use for BarBill / RestroBill.
   - `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` — its password.
   (The app's updater public key is the same one the other products use, so the same private key must sign.)
   Paste them only into the GitHub secret boxes — never into chat, files or the repo.
3. Admin page → add the product with the exact id `manokshmi-carcare` before issuing any key.

## Every release
1. Change the version in the four places above (e.g. 0.1.1).
2. `npm install` then `npm test` — must end with 0 failed.
3. Commit, tag `v0.1.1`, push the tag. GitHub Actions builds the installer (draft release).
4. Publish the draft release, install it on your own PC, test, then sell.
