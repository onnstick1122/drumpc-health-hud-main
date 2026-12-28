# PC Health Monitor

Responsive Next.js 14 App Router and Electron Windows hardware diagnostics dashboard. Starts in **PC Audit** mode with live streaming telemetry (`1.5s` persistent worker) and includes a cross-platform **Phone Check** tab with USB device scanning (Windows desktop) and QR handoff.

## Run locally

Requirements: Node.js 18.17 or newer and Windows 10/11 for live local hardware telemetry.

```sh
npm install
npm run dev
```

Open `http://localhost:3000`. On Windows loopback requests, PC Audit streams real host hardware telemetry dynamically (`os.hostname()`, `os.cpus()`, `os.uptime()`, WMI/CIM, `Get-PhysicalDisk` / `Get-StorageReliabilityCounter`, and `nvidia-smi.exe` when available).

## Build

```sh
npm run build
npm run electron:build
```

## Deployment note

When deployed on Vercel (non-Windows Linux), the app never spawns PowerShell and serves generic animated sample telemetry labeled **`WEB PREVIEW • SAMPLE TELEMETRY`**, while keeping **Phone Check** active for mobile visitors and exposing a **Download Windows (.exe)** button in browsers.

## Generic web preview profile

- Device: `WORKSTATION-01`
- CPU: `8-Core Desktop Processor`
- RAM: `32.0 GB DDR5 (Sample Preview)`
- GPU: `Dedicated Graphics GPU`
- Storage: `1000 GB Drive C: (Sample)`
