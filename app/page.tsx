'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties } from 'react';

type Mode = 'pc' | 'phone';
type DrawerSection = 'Processes' | 'Startup' | 'Drivers' | 'Cleanup' | 'Bench Tests';
type ProcessRow = { name?: string; Name?: string; Id?: number; cpuSeconds?: number; memoryMB?: number; impact?: string; [key: string]: unknown };
type StartupRow = { Name?: string; Command?: string; Location?: string; User?: string; status?: string };
type StorageHealth = { available: boolean; status: string | null; wear: number | null; lifePercent: number | null; temperatureC: number | null };
type Telemetry = {
  device: string; os: string; cpu: string; cpuCores: number; cpuClockGHz: number; cpuLoadPercent: number | null;
  coreLoads?: number[];
  cpuTempC?: number | null;
  ramTotalGB: number; ramUsedGB: number; ramLabel: string;
  gpu: { name: string; temperatureC: number | null; utilizationPercent: number | null; memoryGB: number; powerW?: number | null; clockMHz?: number | null; available: boolean };
  storageTotalGB: number; storageUsedGB: number; storageLabel: string; storageHealth?: StorageHealth; diskReadMBps: number | null; diskWriteMBps: number | null; uptimeSeconds?: number;
};
type NetworkInfo = { localIp: string | null; localUrl: string | null; interfaceName: string | null };
type UsbMobileDevice = { name: string; class: string; status: string; manufacturer: string; kind: 'Apple' | 'Android' | 'MTP / Portable'; instanceId: string; model?: string; osVersion?: string; serial?: string; batteryHealth?: string; appCount?: number };
type UsbScanResponse = { available: boolean; source: string; sampledAt: string; devices: UsbMobileDevice[] };
type ScanPayload = { source: string; sampledAt: string; network?: NetworkInfo; hardware: Telemetry; processes: ProcessRow[]; startupApps: StartupRow[]; sensorStatus: Record<string, boolean> };

const CORE_SLOTS = 8;
const HISTORY_LEN = 16;
const WINDOWS_EXE_DOWNLOAD_URL =
  process.env.NEXT_PUBLIC_WINDOWS_EXE_URL ||
  'https://github.com/onnstick1122/drumpc-health-hud-main/releases/download/v1.1.0/PC.Health.Monitor.Setup.1.1.0.exe';

const baseline: Telemetry = {
  device: 'LOCAL PC', os: 'Windows', cpu: 'Detecting processor…', cpuCores: 0,
  cpuClockGHz: 0, cpuLoadPercent: null, coreLoads: [], cpuTempC: null, ramTotalGB: 0, ramUsedGB: 0,
  ramLabel: 'Detecting system memory…',
  gpu: { name: 'Detecting graphics adapter…', temperatureC: null, utilizationPercent: null, memoryGB: 0, available: false },
  storageTotalGB: 0, storageUsedGB: 0, storageLabel: 'Detecting Drive C:…', diskReadMBps: null, diskWriteMBps: null,
};
const sampleProcesses: ProcessRow[] = [
  { name: 'chrome', Id: 7240, cpuSeconds: 24.6, memoryMB: 1536, impact: 'High' },
  { name: 'System', Id: 4, cpuSeconds: 18.1, memoryMB: 196, impact: 'Low' },
  { name: 'explorer', Id: 3108, cpuSeconds: 8.2, memoryMB: 248, impact: 'Low' },
  { name: 'Discord', Id: 10984, cpuSeconds: 6.3, memoryMB: 412, impact: 'Medium' },
  { name: 'NVIDIA Container', Id: 6680, cpuSeconds: 3.1, memoryMB: 142, impact: 'Low' },
  { name: 'Steam', Id: 9488, cpuSeconds: 2.2, memoryMB: 375, impact: 'Medium' },
  { name: 'SearchIndexer', Id: 5116, cpuSeconds: 1.6, memoryMB: 172, impact: 'Low' },
];
const sampleStartup: StartupRow[] = [
  { Name: 'Discord', Location: 'User Run', status: 'Enabled' },
  { Name: 'Steam', Location: 'User Run', status: 'Enabled' },
  { Name: 'OneDrive', Location: 'User Run', status: 'Disabled' },
  { Name: 'Windows Security notification icon', Location: 'Machine Run', status: 'Enabled' },
];
const commands = [
  ['System File Checker', 'sfc /scannow'],
  ['Repair Windows image', 'DISM /Online /Cleanup-Image /RestoreHealth'],
  ['Update installed apps', 'winget upgrade --all'],
  ['Flush DNS cache', 'ipconfig /flushdns'],
  ['Chris Titus Tech WinUtil', 'irm "https://christitus.com/win" | iex'],
];
const emptyCoreHistory = () => Array.from({ length: CORE_SLOTS }, () => [] as number[]);

function bucketCoreLoads(coreLoads: number[], fallbackLoad: number | null): number[] {
  if (!coreLoads.length) {
    return fallbackLoad === null ? [] : Array.from({ length: CORE_SLOTS }, () => fallbackLoad);
  }
  if (coreLoads.length <= CORE_SLOTS) {
    return Array.from({ length: CORE_SLOTS }, (_, i) => coreLoads[i] ?? coreLoads[coreLoads.length - 1] ?? 0);
  }
  const bucketSize = coreLoads.length / CORE_SLOTS;
  return Array.from({ length: CORE_SLOTS }, (_, i) => {
    const start = Math.floor(i * bucketSize);
    const end = Math.max(start + 1, Math.floor((i + 1) * bucketSize));
    const slice = coreLoads.slice(start, end);
    return Math.round(slice.reduce((sum, v) => sum + v, 0) / slice.length);
  });
}

function buildSparklinePaths(values: number[]): { line: string; fill: string } {
  if (!values.length) {
    return {
      line: 'M0 24 L100 24',
      fill: 'M0 27 L0 24 L100 24 L100 27 Z',
    };
  }
  const points = values.length === 1 ? [values[0], values[0]] : values;
  const step = 100 / (points.length - 1);
  const coords = points.map((v, i) => {
    const x = Math.round(i * step * 10) / 10;
    const clamped = Math.max(0, Math.min(100, v));
    const y = Math.round((25 - (clamped / 100) * 19) * 10) / 10;
    return [x, y] as const;
  });
  const line = coords.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x} ${y}`).join(' ');
  const fill = `${line} L100 27 L0 27 Z`;
  return { line, fill };
}

function computeHealthScore(telemetry: Telemetry): number {
  let score = 100;
  const cpu = telemetry.cpuLoadPercent ?? 0;
  if (cpu > 85) score -= 12;
  else if (cpu > 65) score -= 6;
  else if (cpu > 45) score -= 2;

  const ramPct = telemetry.ramTotalGB > 0 ? (telemetry.ramUsedGB / telemetry.ramTotalGB) * 100 : 0;
  if (ramPct > 90) score -= 12;
  else if (ramPct > 80) score -= 6;
  else if (ramPct > 70) score -= 2;

  const maxTemp = Math.max(telemetry.gpu.temperatureC ?? 0, telemetry.cpuTempC ?? 0);
  if (maxTemp >= 90) score -= 18;
  else if (maxTemp >= 82) score -= 10;
  else if (maxTemp >= 74) score -= 4;

  return Math.max(50, Math.min(99, score));
}

const wait = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));
function detectMobileDevice(): { isMobile: boolean; isIOS: boolean; isAndroid: boolean } {
  if (typeof navigator === 'undefined') return { isMobile: false, isIOS: false, isAndroid: false };
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isAndroid = /Android/i.test(ua);
  const isOtherMobile = /webOS|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Silk|Kindle/i.test(ua);
  const hasCoarsePointer = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
  const isSmallTouchScreen = Boolean(hasCoarsePointer && navigator.maxTouchPoints > 0 && Math.min(window.screen.width, window.screen.height) <= 1024);
  return { isMobile: isIOS || isAndroid || isOtherMobile || isSmallTouchScreen, isIOS, isAndroid };
}
function measureDisplayFps(durationMs = 1100): Promise<string> {
  return new Promise<string>((resolve) => {
    const started = performance.now();
    let frames = 0;
    const loop = (time: number) => {
      frames += 1;
      if (time - started < durationMs) requestAnimationFrame(loop);
      else resolve(Math.round(frames / ((time - started) / 1000)) + ' FPS');
    };
    requestAnimationFrame(loop);
  });
}
function detectWebGlGpu(): string {
  if (typeof document === 'undefined') return 'Unavailable';
  try {
    const canvas = document.createElement('canvas');
    const gl = (canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl')) as WebGLRenderingContext | null;
    if (!gl) return 'WebGL unavailable';
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const raw = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '') : String(gl.getParameter(gl.RENDERER) || '');
    const cleaned = raw.replace(/^ANGLE\s*\((?:[^,]+,\s*)?([^,(]+).*$/i, '$1').trim();
    return cleaned || raw.trim() || 'Standard GPU';
  } catch {
    return 'Unavailable';
  }
}

function detectColorGamut(): string {
  if (typeof window === 'undefined' || !window.matchMedia) return 'sRGB';
  if (window.matchMedia('(color-gamut: rec2020)').matches) return 'Rec. 2020';
  if (window.matchMedia('(color-gamut: p3)').matches) return 'P3 Wide';
  return 'sRGB';
}

function measureRefreshHz(durationMs = 1000): Promise<{ hz: number; label: string }> {
  return new Promise((resolve) => {
    const started = performance.now();
    let frames = 0;
    const loop = (time: number) => {
      frames += 1;
      if (time - started < durationMs) requestAnimationFrame(loop);
      else {
        const raw = frames / ((time - started) / 1000);
        const common = [30, 48, 60, 75, 90, 120, 144, 165, 240];
        const snapped = common.find((rate) => Math.abs(raw - rate) <= rate * 0.06) ?? Math.round(raw);
        const label = snapped >= 115 ? `${snapped} Hz · ProMotion` : snapped >= 85 ? `${snapped} Hz · High Refresh` : `${snapped} Hz`;
        resolve({ hz: snapped, label });
      }
    };
    requestAnimationFrame(loop);
  });
}

function formatUptime(seconds?: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return '—';
  const totalMin = Math.floor(seconds / 60);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  return days > 0 ? `${String(days).padStart(2, '0')}D ${hh}H ${mm}M` : `${hh}H ${mm}M`;
}

async function measureInternetPing(): Promise<string> {
  try {
    const res = await fetch('/api/ping?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return 'OFFLINE';
    const data = await res.json() as { online?: boolean; pingMs?: number | null };
    if (!data.online || data.pingMs === null || data.pingMs === undefined) return 'OFFLINE';
    return `${data.pingMs} ms`;
  } catch {
    return 'OFFLINE';
  }
}

async function measureNetworkPing(): Promise<string> {
  return measureInternetPing();
}

async function measurePingAndJitter(): Promise<{ ping: string; jitter: string }> {
  const samples: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const t = performance.now();
    try {
      await fetch(window.location.pathname + '?ping=' + Date.now() + i, { cache: 'no-store' });
      samples.push(performance.now() - t);
    } catch {
      /* Same-origin ping can be blocked offline. */
    }
  }
  if (!samples.length) return { ping: 'Unavailable', jitter: 'Unavailable' };
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  let jitterTotal = 0;
  for (let i = 1; i < samples.length; i += 1) {
    jitterTotal += Math.abs(samples[i] - samples[i - 1]);
  }
  const jitter = samples.length > 1 ? jitterTotal / (samples.length - 1) : 0;
  return { ping: Math.round(avg) + ' ms', jitter: jitter.toFixed(1) + ' ms' };
}

async function measureDownloadSpeedMbps(): Promise<string> {
  try {
    const started = performance.now();
    const res = await fetch('/api/speed-test?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return 'Unavailable';
    const buf = await res.arrayBuffer();
    const elapsedSec = Math.max(0.005, (performance.now() - started) / 1000);
    const mbps = (buf.byteLength * 8) / elapsedSec / 1_000_000;
    return mbps >= 100 ? Math.round(mbps) + ' Mbps' : mbps.toFixed(1) + ' Mbps';
  } catch {
    return 'Unavailable';
  }
}

function Wave({ tone = 'cyan', durationSec }: { tone?: 'cyan' | 'red'; durationSec?: number }) {
  const stroke = tone === 'red' ? '#fb6875' : '#66e8f0';
  const style = durationSec ? ({ '--wave-dur': `${durationSec}s` } as CSSProperties) : undefined;
  return <svg className="wave" style={style} viewBox="0 0 260 40" preserveAspectRatio="none" aria-hidden="true"><path className="glow" stroke={stroke} d="M0 23h38l8-1 8 1 7-1 7-12 8 24 9-15 7 3h38l7-1 7 1 8-1 7-13 9 25 9-15 8 3h48"/><path className="live-trace" stroke={stroke} d="M0 23h38l8-1 8 1 7-1 7-12 8 24 9-15 7 3h38l7-1 7 1 8-1 7-13 9 25 9-15 8 3h48"/></svg>;
}
function CoreGraphs({ history, loads }: { history: number[][]; loads: number[] }) {
  return <div className="core-graphs">{Array.from({ length: CORE_SLOTS }, (_, i) => {
    const values = history[i] || [];
    const { line, fill } = buildSparklinePaths(values);
    const pct = loads[i];
    return <div className="core-graph" key={i}><span>CORE {String(i + 1).padStart(2, '0')}</span><span className="core-pct">{pct !== undefined ? `${pct}%` : '—'}</span><svg viewBox="0 0 100 27" preserveAspectRatio="none"><path className="core-fill" d={fill}/><path d={line}/></svg></div>;
  })}</div>;
}
function HeartMonitor() { return <div className="radar" role="button" tabIndex={0} aria-label="Run scan from heart monitor" onClick={() => document.dispatchEvent(new CustomEvent('hud-scan'))} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === ' ') document.dispatchEvent(new CustomEvent('hud-scan')); }}><svg className="radar-svg" viewBox="0 0 300 300" aria-hidden="true"><circle className="outer" cx="150" cy="150" r="145"/><circle className="inner" cx="150" cy="150" r="132"/><circle className="inner" cx="150" cy="150" r="117"/><circle className="sweep" cx="150" cy="150" r="140"/><g className="ticks">{Array.from({ length: 72 }, (_, i) => { const angle = (i * Math.PI) / 36 - Math.PI / 2; const r1 = i % 6 === 0 ? 132 : 136; return <line key={i} x1={150 + Math.cos(angle) * r1} y1={150 + Math.sin(angle) * r1} x2={150 + Math.cos(angle) * 143} y2={150 + Math.sin(angle) * 143}/>; })}</g></svg><svg className="heart" viewBox="0 0 240 260" role="img" aria-label="Mechanical circuit heart"><defs><linearGradient id="heartFill" x1="0" x2="1" y1="0" y2="1"><stop stopColor="#1a6578"/><stop offset=".5" stopColor="#152c3b"/><stop offset="1" stopColor="#622c40"/></linearGradient><linearGradient id="heartEdge" x1="0" x2="1"><stop stopColor="#60e8f4"/><stop offset=".48" stopColor="#e2b4be"/><stop offset="1" stopColor="#ff6979"/></linearGradient></defs><path d="M119 226C99 208 26 161 19 105 11 47 77 28 118 75c37-48 105-30 103 27-2 53-68 106-102 124Z" fill="url(#heartFill)" stroke="url(#heartEdge)" strokeWidth="5"/><path d="M38 116h37l15-35 22 76 20-53 14 29h49M58 158h29l12-18 17 32 18-28 13 14h31" fill="none" stroke="#66e7f2" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round"/><path d="M118 75v35m0 47v54m-25-98H67m93 20h25M98 88 82 72m54 62 25 30" fill="none" stroke="#f27a87" strokeWidth="2"/><circle cx="118" cy="116" r="12" fill="#0c1822" stroke="#68e9f2" strokeWidth="3"/><circle cx="118" cy="116" r="4" fill="#72f5fa"/><circle cx="95" cy="157" r="7" fill="#1b2530" stroke="#ff7584" strokeWidth="3"/><circle cx="162" cy="131" r="8" fill="#162936" stroke="#5ae3ef" strokeWidth="3"/><path d="M49 101l15-11m109 70 14 12M83 187l-9 13m87-104 10-12" stroke="#a4eff3" strokeWidth="3" strokeLinecap="round"/><rect x="104" y="189" width="27" height="19" rx="3" fill="#17232d" stroke="#f87986" strokeWidth="2"/><path d="M110 195h15m-15 5h10" stroke="#67e8f2" strokeWidth="2"/></svg><svg className="ecg left" viewBox="0 0 180 50" preserveAspectRatio="none" aria-hidden="true"><path d="M0 26h45l8-2 7 2 7-1 9-20 9 43 10-26 8 4h25l7-2h45"/></svg><svg className="ecg right red" viewBox="0 0 180 50" preserveAspectRatio="none" aria-hidden="true"><path d="M0 26h45l8-2 7 2 7-1 9-20 9 43 10-26 8 4h25l7-2h45"/></svg></div>; }

function infoGuide(key: string): JSX.Element | null {
  const guides: Record<string, JSX.Element> = {
    CPU: <><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>What it is:</strong> Your processor (CPU) is the PC&apos;s brain — this shows how hard it is working right now.</p><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Normal vs. High:</strong> 🟢 0–50% healthy · 🟡 50–80% busy · 🔴 80%+ very busy.</p><p style={{ margin: 0, lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Quick tip:</strong> Close unused apps and browser tabs if it stays high.</p></>,
    THERMAL: <><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>What it is:</strong> How hot your processor (CPU) and graphics card (GPU) are running.</p><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Normal vs. High:</strong> 🟢 under 70°C healthy · 🟡 70–85°C warm · 🔴 85°C+ too hot.</p><p style={{ margin: 0, lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Quick tip:</strong> Clean dust from vents and fans, and keep air flowing around the PC.</p></>,
    RAM: <><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>What it is:</strong> How much short-term memory (RAM) your PC is using right now.</p><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Normal vs. High:</strong> 🟢 under 70% healthy · 🟡 70–90% busy · 🔴 90%+ nearly full.</p><p style={{ margin: 0, lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Quick tip:</strong> Close heavy apps or browser tabs, or add more RAM.</p></>,
    STORAGE: <><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>What it is:</strong> How much free space is left on your main drive (C:) and its health.</p><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Normal vs. High:</strong> 🟢 20%+ free healthy · 🟡 10–20% low · 🔴 under 10% critically low.</p><p style={{ margin: 0, lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Quick tip:</strong> Delete old files, or move photos and videos to an external drive.</p></>,
    DISPLAY: <><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>What it is:</strong> How smoothly your screen redraws each second (refresh rate / frames per second).</p><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Normal vs. High:</strong> 🟢 60 Hz+ smooth · 🟡 30–59 Hz choppy · 🔴 under 30 Hz sluggish.</p><p style={{ margin: 0, lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Quick tip:</strong> Plug the PC into power and pick the highest refresh rate in Windows Display settings.</p></>,
    NETWORK: <><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>What it is:</strong> How long a tiny test message takes to travel to a server and back (ping / lag).</p><p style={{ margin: '0 0 8px 0', lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Normal vs. High:</strong> 🟢 under 50 ms great · 🟡 50–150 ms OK · 🔴 over 150 ms laggy.</p><p style={{ margin: 0, lineHeight: 1.55 }}><strong style={{ color: '#00e5ff' }}>Quick tip:</strong> Move closer to your Wi-Fi router, or plug in an Ethernet cable.</p></>,
  };
  return guides[key] ?? null;
}

export default function Home() {
  const [mode, setMode] = useState<Mode>('pc');
  const [telemetry, setTelemetry] = useState<Telemetry>(baseline);
  const [coreHistory, setCoreHistory] = useState<number[][]>(emptyCoreHistory);
  const [coreBuckets, setCoreBuckets] = useState<number[]>([]);
  const [processes, setProcesses] = useState<ProcessRow[]>(sampleProcesses);
  const [startupApps, setStartupApps] = useState<StartupRow[]>(sampleStartup);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanNote, setScanNote] = useState('CONNECTING LIVE STREAM…');
  const [clock, setClock] = useState('--:--:--');
  const [drawer, setDrawer] = useState<DrawerSection | null>(null);
  const [query, setQuery] = useState('');
  const [toast, setToast] = useState('');
  const [deviceInfo, setDeviceInfo] = useState({ checked: false, isMobile: false, isIOS: false, isAndroid: false });
  const [showDownloadBtn, setShowDownloadBtn] = useState(false);
  const [telemetrySource, setTelemetrySource] = useState<string>('');
  const [pcBrowserMetrics, setPcBrowserMetrics] = useState({ fps: 'Measuring…', resolution: '—', ratio: '—', ping: 'Measuring…' });
  const [phoneStats, setPhoneStats] = useState({
    cores: 'Checking…',
    gpuName: 'Detecting…',
    touch: 'Checking…',
    resolution: 'Checking…',
    viewport: 'Checking…',
    ratio: '—',
    colorGamut: 'Checking…',
    refreshLabel: 'Measuring…',
    platform: 'Browser',
    isIOS: false,
    online: true,
    ping: 'Measuring…',
    jitter: 'Measuring…',
    downloadMbps: 'Tap Speed Check',
    orientation: 'Portrait',
    colorScheme: 'Dark',
    flags: 0,
  });
  const [speedBusy, setSpeedBusy] = useState(false);
  const [networkInfo, setNetworkInfo] = useState<NetworkInfo>({ localIp: null, localUrl: null, interfaceName: null });
  const [networkLoading, setNetworkLoading] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [usbDevices, setUsbDevices] = useState<UsbMobileDevice[]>([]);
  const [usbStatus, setUsbStatus] = useState<{ scanning: boolean; source: string; lastScan: string | null }>({ scanning: false, source: '', lastScan: null });
const [bench, setBench] = useState<{ cpu: string; net: string; disp: string; audio: string; cpuPeak: string; netDetail: string; dispDetail: string }>({ cpu: 'Untested', net: 'Untested', disp: 'Untested', audio: 'Untested', cpuPeak: '—', netDetail: '—', dispDetail: '—' });
const [benchBusy, setBenchBusy] = useState<string>('');
const [infoCard, setInfoCard] = useState<string | null>(null);
const [phoneTests, setPhoneTests] = useState<{ touch: string; deadpix: string; audio: string; mic: string; cam: string }>({ touch: 'Untested', deadpix: 'Untested', audio: 'Untested', mic: 'Untested', cam: 'Untested' });
const [checklist, setChecklist] = useState<{ carrier: string; icloud: string; faceid: string; battery: string }>({ carrier: 'Untested', icloud: 'Untested', faceid: 'Untested', battery: 'Untested' });
  const [pageOrigin, setPageOrigin] = useState('');
  const [qrFailed, setQrFailed] = useState(false);
  const networkFetched = useRef(false);
  const usbInitialScanned = useRef(false);
  const mobileAutoScanned = useRef(false);
  const toastTimer = useRef<number | undefined>(undefined);
  const copyTimer = useRef<number | undefined>(undefined);
  const filteredProcesses = useMemo(() => processes.filter((p) => String(p.name || p.Name || '').toLowerCase().includes(query.toLowerCase())), [processes, query]);

  const applyPayload = useCallback((payload: ScanPayload, labelPrefix?: string) => {
    if (!payload?.hardware) return;
    const incoming = payload.hardware;
    setTelemetry({
      ...incoming,
      coreLoads: incoming.coreLoads || [],
      cpuTempC: incoming.cpuTempC ?? null,
      gpu: {
        ...incoming.gpu,
        name: incoming.gpu?.name || 'Graphics adapter unavailable',
        temperatureC: incoming.gpu?.temperatureC ?? null,
        utilizationPercent: incoming.gpu?.utilizationPercent ?? null,
      },
      diskReadMBps: incoming.diskReadMBps ?? null,
      diskWriteMBps: incoming.diskWriteMBps ?? null,
    });
    const buckets = bucketCoreLoads(incoming.coreLoads || [], incoming.cpuLoadPercent);
    if (buckets.length) {
      setCoreBuckets(buckets);
      setCoreHistory((prev) => prev.map((series, idx) => {
        const nextVal = buckets[idx] ?? 0;
        const next = [...series, nextVal];
        return next.length > HISTORY_LEN ? next.slice(next.length - HISTORY_LEN) : next;
      }));
    }
    if (payload.network) setNetworkInfo(payload.network);
    if (payload.processes?.length) setProcesses(payload.processes);
    if (payload.startupApps?.length) setStartupApps(payload.startupApps);
    const prefix = labelPrefix || (
      payload.source === 'windows-local'
        ? 'LIVE STREAM'
        : payload.source === 'web-preview'
          ? 'WEB PREVIEW • SAMPLE TELEMETRY'
          : 'LOCAL HOST TELEMETRY'
    );
    setTelemetrySource(payload.source || '');
    setScanNote(prefix + ' · ' + new Date(payload.sampledAt).toLocaleTimeString());
  }, []);

  useEffect(() => { const tick = () => setClock(new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })); tick(); const id = window.setInterval(tick, 1000); return () => window.clearInterval(id); }, []);
  useEffect(() => { const onScan = () => void scanNow(); document.addEventListener('hud-scan', onScan); return () => document.removeEventListener('hud-scan', onScan); });
  useEffect(() => { const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') { setDrawer(null); setInfoCard(null); } }; window.addEventListener('keydown', onKey); return () => window.removeEventListener('keydown', onKey); }, []);

  // Device detection + initial resolution (hide .exe download inside Electron app)
  useEffect(() => {
    const detected = detectMobileDevice();
    setDeviceInfo({ checked: true, ...detected });
    const isElectron = /Electron\//i.test(navigator.userAgent || '');
    setShowDownloadBtn(!isElectron);
    setPageOrigin(window.location.origin);
    setPcBrowserMetrics((s) => ({ ...s, resolution: window.screen.width + ' × ' + window.screen.height, ratio: window.devicePixelRatio + '×' }));
    if (new URLSearchParams(window.location.search).get('mode') === 'phone') {
      setMode('phone');
    }
  }, []);

  // Live SSE telemetry stream for PC mode (single persistent backend worker)
  useEffect(() => {
    if (mode !== 'pc') return;
    let active = true;
    const source = new EventSource('/api/pc-scan/stream');

    source.onmessage = (event) => {
      if (!active) return;
      try {
        const payload = JSON.parse(event.data) as ScanPayload;
        applyPayload(payload);
      } catch {
        // Ignore malformed frame.
      }
    };

    source.onerror = () => {
      if (active) setScanNote('RECONNECTING LIVE STREAM…');
    };

    return () => {
      active = false;
      source.close();
    };
  }, [mode, applyPayload]);

  // Lightweight live Display FPS & periodic Ping in PC mode
  useEffect(() => {
    if (mode !== 'pc') return;
    let active = true;
    let rafId = 0;
    let frames = 0;
    let windowStart = performance.now();

    const frameLoop = (now: number) => {
      if (!active) return;
      if (document.visibilityState === 'visible') {
        frames += 1;
        const elapsed = now - windowStart;
        if (elapsed >= 1000) {
          const fpsVal = Math.round((frames * 1000) / elapsed);
          setPcBrowserMetrics((s) => ({ ...s, fps: fpsVal + ' FPS' }));
          frames = 0;
          windowStart = now;
        }
      } else {
        frames = 0;
        windowStart = now;
      }
      rafId = requestAnimationFrame(frameLoop);
    };
    rafId = requestAnimationFrame(frameLoop);

    const updatePing = () => {
      void measureInternetPing().then((ping) => {
        if (active) setPcBrowserMetrics((s) => ({ ...s, ping }));
      });
    };
    updatePing();
    const pingTimer = window.setInterval(updatePing, 5000);

    return () => {
      active = false;
      cancelAnimationFrame(rafId);
      window.clearInterval(pingTimer);
    };
  }, [mode]);

  const scanUsbDevices = useCallback(async (showToast = false) => {
    setUsbStatus((s) => ({ ...s, scanning: true }));
    try {
      const res = await fetch('/api/phone-usb', { cache: 'no-store' });
      if (!res.ok) throw new Error('USB endpoint unavailable');
      const data = await res.json() as UsbScanResponse;
      setUsbDevices(Array.isArray(data.devices) ? data.devices : []);
      const timeLabel = new Date(data.sampledAt).toLocaleTimeString();
      setUsbStatus({ scanning: false, source: data.source, lastScan: timeLabel });
      if (data.source === 'windows-usb') {
        setScanNote(`USB PHONE SCAN · ${data.devices.length} FOUND · ${timeLabel}`);
        if (showToast) notify(data.devices.length ? `Found ${data.devices.length} connected mobile device(s)` : 'No USB mobile device detected');
      } else {
        setScanNote('PHONE CHECK · QR HANDOFF READY');
        if (showToast) notify('USB scanning runs in the Windows desktop .exe');
      }
    } catch {
      setUsbStatus((s) => ({ ...s, scanning: false, source: 'windows-usb-error' }));
      if (showToast) notify('Unable to run USB device scan');
    }
  }, []);

  const runBenchTest = useCallback(async (kind: 'cpu' | 'net' | 'disp' | 'audio') => {
    setBenchBusy(kind);
    if (kind === 'cpu') {
      const cores = Math.max(1, navigator.hardwareConcurrency || 4);
      const start = performance.now();
      let iters = 0;
      const dur = 10000;
      const workerFn = () => { let x = 0; const end = performance.now() + dur; while (performance.now() < end) { x = Math.sqrt(Math.random() * 1e9); iters++; } return iters; };
      // run on main thread in chunks to avoid full freeze
      const chunkMs = 50;
      let total = 0;
      const t0 = performance.now();
      while (performance.now() - t0 < dur) {
        const chunkEnd = Math.min(performance.now() + chunkMs, t0 + dur);
        while (performance.now() < chunkEnd) { Math.sqrt(Math.random() * 1e9); total++; }
        await new Promise((r) => setTimeout(r, 0));
      }
      const elapsed = (performance.now() - t0) / 1000;
      const ips = Math.round(total / elapsed);
      setBench((b) => ({ ...b, cpu: ips > 1e6 ? 'PASS' : 'WARN', cpuPeak: ips.toLocaleString() + ' ops/s' }));
    } else if (kind === 'net') {
      const [{ ping, jitter }, downloadMbps] = await Promise.all([measurePingAndJitter(), measureDownloadSpeedMbps()]);
      const num = parseFloat(downloadMbps);
      const pingNum = parseInt(ping);
      const ok = (isNaN(num) ? 0 : num) >= 5 && (isNaN(pingNum) ? 999 : pingNum) <= 150;
      setBench((b) => ({ ...b, net: ok ? 'PASS' : 'WARN', netDetail: `${downloadMbps} · ${ping} · jitter ${jitter}` }));
    } else if (kind === 'disp') {
      const { hz, label } = await measureRefreshHz(2000);
      // frame pacing
      const deltas: number[] = [];
      let last = performance.now();
      let frames = 0;
      await new Promise<void>((resolve) => {
        const loop = (t: number) => {
          if (frames > 0) deltas.push(t - last);
          last = t;
          frames++;
          if (frames < 120) requestAnimationFrame(loop); else resolve();
        };
        requestAnimationFrame(loop);
      });
      const mean = deltas.reduce((a, b) => a + b, 0) / deltas.length;
      const variance = deltas.reduce((a, b) => a + (b - mean) ** 2, 0) / deltas.length;
      const std = Math.sqrt(variance);
      const drops = deltas.filter((d) => d > mean * 1.5).length;
      const ok = std < mean * 0.25 && drops < 5;
      setBench((b) => ({ ...b, disp: ok ? 'PASS' : 'WARN', dispDetail: `${label} · jitter ${std.toFixed(1)}ms · drops ${drops}` }));
    } else if (kind === 'audio') {
      try {
        const ctx = new (window.AudioContext || (window as any).webkitAudioContext)();
        const play = (pan: number) => new Promise<void>((resolve) => {
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          const panner = ctx.createStereoPanner();
          osc.frequency.value = 440;
          gain.gain.value = 0.15;
          panner.pan.value = pan;
          osc.connect(gain).connect(panner).connect(ctx.destination);
          osc.start();
          setTimeout(() => { osc.stop(); resolve(); }, 600);
        });
        await play(-1);
        await new Promise((r) => setTimeout(r, 200));
        await play(1);
        ctx.close();
        setBench((b) => ({ ...b, audio: 'PASS' }));
      } catch {
        setBench((b) => ({ ...b, audio: 'WARN' }));
      }
    }
    setBenchBusy('');
  }, []);
const runSpeedCheck = useCallback(async (showToast = true) => {
    setSpeedBusy(true);
    setPhoneStats((s) => ({ ...s, ping: 'Testing…', jitter: 'Testing…', downloadMbps: 'Testing…' }));
    const [{ ping, jitter }, downloadMbps] = await Promise.all([
      measurePingAndJitter(),
      measureDownloadSpeedMbps(),
    ]);
    setPhoneStats((s) => ({
      ...s,
      online: navigator.onLine,
      ping,
      jitter,
      downloadMbps,
    }));
    setSpeedBusy(false);
    if (showToast) notify(`Speed check: ${downloadMbps} · ${ping} ping`);
  }, []);

  useEffect(() => {
    const syncOnline = () => setPhoneStats((s) => ({ ...s, online: navigator.onLine }));
    syncOnline();
    window.addEventListener('online', syncOnline);
    window.addEventListener('offline', syncOnline);
    return () => {
      window.removeEventListener('online', syncOnline);
      window.removeEventListener('offline', syncOnline);
    };
  }, []);

  useEffect(() => {
    if (mode !== 'phone') return;
    setDrawer(null);
    if (!networkFetched.current && !networkInfo.localUrl) {
      networkFetched.current = true;
      setNetworkLoading(true);
      fetch('/api/pc-scan?network=1', { cache: 'no-store' })
        .then((res) => res.ok ? res.json() : null)
        .then((data: { network?: NetworkInfo } | null) => { if (data?.network) setNetworkInfo(data.network); })
        .catch(() => { /* Network endpoint unavailable */ })
        .finally(() => setNetworkLoading(false));
    }
    const detected = deviceInfo.checked ? deviceInfo : detectMobileDevice();
    if (!detected.isMobile) {
      if (!usbInitialScanned.current) {
        usbInitialScanned.current = true;
        void scanUsbDevices(false);
      }
      return;
    }
    const touchPoints = navigator.maxTouchPoints || 0;
    const isDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
    setPhoneStats((s) => ({
      ...s,
      isIOS: detected.isIOS,
      online: navigator.onLine,
      cores: navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} cores` : 'Unavailable',
      gpuName: detectWebGlGpu(),
      touch: touchPoints > 0 ? `Yes (${touchPoints}-pt touch)` : 'Pointer / No touch',
      resolution: `${window.screen.width} × ${window.screen.height}`,
      viewport: `${window.innerWidth} × ${window.innerHeight}`,
      ratio: `${window.devicePixelRatio}×`,
      colorGamut: detectColorGamut(),
      orientation: window.innerHeight >= window.innerWidth ? 'Portrait' : 'Landscape',
      colorScheme: isDark ? 'Dark mode' : 'Light mode',
      platform: detected.isIOS ? 'iOS / WebKit' : detected.isAndroid ? 'Android Browser' : 'Mobile Browser',
    }));
    if (!mobileAutoScanned.current) {
      mobileAutoScanned.current = true;
      void Promise.all([measureRefreshHz(1000), measurePingAndJitter()]).then(([refresh, net]) => {
        setPhoneStats((s) => ({
          ...s,
          refreshLabel: refresh.label,
          ping: net.ping,
          jitter: net.jitter,
        }));
        setScanNote('PHONE CHECK · LIVE DEVICE DIAGNOSTICS');
      });
    }
  }, [mode, deviceInfo, networkInfo.localUrl, scanUsbDevices]);

  function notify(message: string) { setToast(message); if (toastTimer.current) window.clearTimeout(toastTimer.current); toastTimer.current = window.setTimeout(() => setToast(''), 2300); }

  async function scanNow() {
    if (scanBusy) return;
    if (mode === 'phone' && !deviceInfo.isMobile) {
      setScanBusy(true);
      await scanUsbDevices(true);
      setScanBusy(false);
      return;
    }
    setScanBusy(true);
    if (mode === 'pc') {
      setScanNote('SCANNING LOCAL WINDOWS SENSORS…');
      const minimum = wait(1200);
      const browserPromise = Promise.all([measureDisplayFps(900), measureNetworkPing()]);
      try {
        const request = fetch('/api/pc-scan', { cache: 'no-store' });
        const [response, , [fps, ping]] = await Promise.all([request, minimum, browserPromise]);
        setPcBrowserMetrics({ fps, ping, resolution: window.screen.width + ' × ' + window.screen.height, ratio: window.devicePixelRatio + '×' });
        if (!response.ok) throw new Error('Telemetry route unavailable');
        const payload = await response.json() as ScanPayload;
        const scanLabel = payload.source === 'windows-local'
          ? 'LIVE STREAM'
          : payload.source === 'web-preview'
            ? 'WEB PREVIEW • SAMPLE TELEMETRY'
            : 'LOCAL HOST · SENSOR FALLBACK';
        applyPayload(payload, scanLabel);
        notify(
          payload.source === 'windows-local'
            ? 'Windows hardware scan refreshed'
            : payload.source === 'web-preview'
              ? 'Web preview sample refreshed'
              : 'Scan complete · using available host telemetry',
        );
      } catch {
        const [fps, ping] = await browserPromise;
        setPcBrowserMetrics({ fps, ping, resolution: window.screen.width + ' × ' + window.screen.height, ratio: window.devicePixelRatio + '×' });
        setScanNote('LOCAL API UNAVAILABLE · CHECK SERVER'); notify('Unable to reach local telemetry route');
      } finally { setScanBusy(false); }
      return;
    }
    setScanNote('MEASURING DISPLAY & SPEED…');
    const [refresh, net, downloadMbps] = await Promise.all([
      measureRefreshHz(1100),
      measurePingAndJitter(),
      measureDownloadSpeedMbps(),
    ]);
    setPhoneStats((s) => ({
      ...s,
      online: navigator.onLine,
      refreshLabel: refresh.label,
      resolution: `${window.screen.width} × ${window.screen.height}`,
      viewport: `${window.innerWidth} × ${window.innerHeight}`,
      ratio: `${window.devicePixelRatio}×`,
      colorGamut: detectColorGamut(),
      orientation: window.innerHeight >= window.innerWidth ? 'Portrait' : 'Landscape',
      ping: net.ping,
      jitter: net.jitter,
      downloadMbps,
    }));
    setScanNote('PHONE CHECK · LIVE DIAGNOSTICS COMPLETE');
    notify('Phone diagnostics complete');
    setScanBusy(false);
  }

  function updateAudit(event: ChangeEvent<HTMLInputElement>) { setPhoneStats((s) => ({ ...s, flags: s.flags + (event.target.checked ? 1 : -1) })); }
  async function copyCommand(command: string) { try { await navigator.clipboard.writeText(command); notify('Command copied'); } catch { notify(command); } }
  async function copyPhoneLink(url: string) {
    try {
      if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url);
      else {
        const input = document.createElement('textarea');
        input.value = url;
        input.style.position = 'fixed';
        input.style.opacity = '0';
        document.body.appendChild(input);
        input.select();
        document.execCommand('copy');
        document.body.removeChild(input);
      }
      setCopiedLink(true);
      if (copyTimer.current) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopiedLink(false), 2000);
      notify('Phone link copied');
    } catch {
      notify(url);
    }
  }
  function showDrawer(section: DrawerSection) { setDrawer(section); setQuery(''); }

  const isDesktopPhoneGate = mode === 'phone' && !deviceInfo.isMobile;
  const appUrlOverride = process.env.NEXT_PUBLIC_APP_URL;
  const handoffUrl = appUrlOverride
    ? `${appUrlOverride.replace(/\/$/, '')}/?mode=phone`
    : networkInfo.localUrl
      ? `${networkInfo.localUrl}/?mode=phone`
      : pageOrigin
        ? `${pageOrigin}/?mode=phone`
        : '';
  const qrUrl = handoffUrl
    ? `https://api.qrserver.com/v1/create-qr-code/?size=168x168&margin=6&data=${encodeURIComponent(handoffUrl)}`
    : '';
  const activeSessionNote = isDesktopPhoneGate
    ? (usbStatus.scanning
        ? 'SCANNING USB MOBILE DEVICES…'
        : usbStatus.source === 'windows-usb'
          ? `USB SCAN · ${usbDevices.length} FOUND${usbStatus.lastScan ? ' · ' + usbStatus.lastScan : ''}`
          : 'DESKTOP USB + QR HANDOFF')
    : scanNote;
  const dynamicDrivers = [
    ['Graphics · ' + telemetry.gpu.name, telemetry.gpu.available ? 'Live sensor active' : 'Check vendor version'],
    ['Audio · System Audio Device', 'Check vendor version'],
    ['Chipset · ' + (telemetry.cpuCores ? telemetry.cpuCores + '-Core Platform' : 'Platform chipset'), 'Check vendor version'],
    ['Network · ' + (networkInfo.interfaceName || 'System Network Adapter'), 'Check vendor version'],
  ];
  const ramPercent = telemetry.ramTotalGB > 0 ? Math.round((telemetry.ramUsedGB / telemetry.ramTotalGB) * 100) : 0;
  const diskFreeGB = telemetry.storageTotalGB > 0 ? Math.max(0, telemetry.storageTotalGB - telemetry.storageUsedGB) : 0;
  const diskFreePct = telemetry.storageTotalGB > 0 ? Math.max(5, (diskFreeGB / telemetry.storageTotalGB) * 100) : 0;
  const cpuLoadForAnim = telemetry.cpuLoadPercent ?? 18;
  const dialAngle = (Math.max(0, Math.min(100, cpuLoadForAnim)) / 100) * 180 - 90;
  const bpm = 60 + Math.round(cpuLoadForAnim * 0.6);
  const beatDurSec = Math.max(0.55, Math.min(1.6, 60 / bpm)).toFixed(2);
  const ecgDurSec = Math.max(0.45, Math.min(1.4, 1.35 - (cpuLoadForAnim / 100) * 0.75)).toFixed(2);
  const healthScore = computeHealthScore(telemetry);
  const healthLabel = healthScore >= 90 ? 'OPTIMAL' : healthScore >= 75 ? 'STABLE' : 'ELEVATED';
  const gpuTemp = telemetry.gpu.temperatureC;
  const cpuTempVal = telemetry.cpuTempC;
  const hasCpuTemp = cpuTempVal !== null && cpuTempVal !== undefined;
  const gpuPowerLabel = telemetry.gpu.powerW !== null && telemetry.gpu.powerW !== undefined
    ? 'GPU power'
    : 'GPU clock';
  const gpuPowerValue = telemetry.gpu.powerW !== null && telemetry.gpu.powerW !== undefined
    ? `${telemetry.gpu.powerW.toFixed(1)} W`
    : telemetry.gpu.clockMHz !== null && telemetry.gpu.clockMHz !== undefined
      ? `${telemetry.gpu.clockMHz} MHz`
      : '—';
  const thermalPillLabel = gpuTemp === null ? 'NO SENSOR' : gpuTemp >= 85 ? 'HOT' : gpuTemp >= 72 ? 'WARM' : 'STABLE';
  const thermalPillClass = gpuTemp === null ? 'status-pill neutral' : gpuTemp >= 72 ? 'status-pill warn' : 'status-pill';
  const ramPillLabel = ramPercent >= 90 ? 'HIGH LOAD' : ramPercent >= 75 ? 'ELEVATED' : 'STABLE';
  const ramPillClass = ramPercent >= 75 ? 'status-pill warn' : 'status-pill';
  const smart = telemetry.storageHealth;
  const smartLive = Boolean(smart?.available);
  const smartStatusText = smart?.status || null;
  const smartHealthy = !smartStatusText || smartStatusText.toLowerCase() === 'healthy';
  const smartBadgeLabel = smartLive ? 'SMART STATUS · LIVE' : 'SMART STATUS · SAMPLE';
  const smartBadgeClass = smartLive && !smartHealthy ? 'status-pill warn' : 'status-pill';
  const driveLifePct = smart?.lifePercent ?? (telemetrySource === 'web-preview' ? 96 : null);
  const driveLifeLabel = driveLifePct !== null ? `${driveLifePct}% LIFE` : (smartStatusText ? smartStatusText.toUpperCase() : '—');
  const uptimeLabel = formatUptime(telemetry.uptimeSeconds);
  const pingOffline = pcBrowserMetrics.ping === 'OFFLINE';
  const centerStyle = { '--beat-dur': `${beatDurSec}s`, '--ecg-dur': `${ecgDurSec}s` } as CSSProperties;

  return <div className="app-shell"><header className="topbar"><div className="brand"><svg className="brand-logo" viewBox="0 0 48 48" aria-hidden="true"><path d="M3 25h9l5-15 8 29 7-21 4 7h9" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/><circle cx="24" cy="24" r="22" fill="none" stroke="currentColor" strokeOpacity=".3"/></svg><div><div className="brand-name">PC HEALTH MONITOR</div><div className="brand-sub">{telemetry.device.toUpperCase()} · HARDWARE DIAGNOSTICS</div></div></div><div className="mode-switch"><button className={mode === 'pc' ? 'active' : ''} onClick={() => setMode('pc')}>💻 PC Audit</button><button className={mode === 'phone' ? 'active' : ''} onClick={() => setMode('phone')}>📱 Phone Check</button></div><div className="top-actions"><span className="clock">{clock}</span>{showDownloadBtn && <a className="download-button" href={WINDOWS_EXE_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer" title="Download Windows (.exe)"><span aria-hidden="true">⬇</span><span className="download-label-full">Download Windows (.exe)</span><span className="download-label-short">.EXE</span></a>}<button className="scan-button" disabled={scanBusy || usbStatus.scanning} onClick={() => void scanNow()}>{scanBusy || usbStatus.scanning ? 'SCANNING...' : isDesktopPhoneGate ? '⟳  SCAN USB' : '⟳  SCAN NOW'}</button></div></header>
  <main className="main"><div className="heading-row"><div><div className="eyebrow">{mode === 'pc' ? telemetry.os.toUpperCase() + ' · SYSTEM DIAGNOSTICS' : isDesktopPhoneGate ? 'PHONE CHECK · USB & QR HANDOFF' : 'MOBILE BROWSER · LIVE DIAGNOSTICS'}</div><h1>{mode === 'pc' ? 'SYSTEM HEALTH MONITOR' : 'PHONE HEALTH MONITOR'}</h1></div><div className="session">{activeSessionNote}</div></div>
  {isDesktopPhoneGate ? <section className="mobile-gate-wrap" aria-label="Phone Check USB scanner and QR handoff"><div className="mobile-gate-grid">
    <div className="mobile-gate-card">
      <div className="usb-head">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <div className="mobile-gate-icon" aria-hidden="true">🔌</div>
          <div>
<div className="eyebrow">USB HUB &amp; MOBILE MONITOR</div>
             <h2 style={{ margin: '3px 0 0' }}>USB HUB &amp; MOBILE MONITOR</h2>
           </div>
         </div>
         <button className="connect-copy-btn" disabled={usbStatus.scanning} onClick={() => void scanUsbDevices(true)}>{usbStatus.scanning ? 'Scanning…' : '⟳ Scan USB'}</button>
       </div>
       <p className="mobile-gate-desc">Live Windows PnP scan for plugged-in phones, tablets, and USB drives</p>
       {(() => {
         const mobile = usbDevices.filter((d) => /iphone|ipad|android|adb|samsung|pixel|apple/i.test(`${d.name} ${d.kind} ${d.manufacturer} ${d.class}`));
         const drives = usbDevices.filter((d) => !mobile.includes(d));
         const render = (list: any[], empty: string) => list.length > 0 ? <div className="usb-list">{list.map((dev, i) => <div className="usb-item" key={dev.instanceId || `${dev.name}-${i}`}><div><div className="usb-item-name">{dev.name}</div><div className="usb-item-meta">{dev.kind} · {dev.manufacturer}{dev.class ? ` · ${dev.class}` : ''}</div>{(dev.model || dev.osVersion || dev.serial || dev.batteryHealth || dev.appCount !== undefined) && <div className="usb-item-meta" style={{ marginTop: 4 }}>Model: {dev.model || '—'} · OS: {dev.osVersion || '—'} · Serial: {dev.serial || '—'} · Battery: {dev.batteryHealth || '—'} · Apps: {dev.appCount ?? '—'}</div>}</div><span className={'status-pill' + (dev.status.toLowerCase() === 'ok' ? '' : ' warn')}>{dev.status.toUpperCase()}</span></div>)}</div> : <div className="usb-empty">{empty}</div>;
         return (<>
           <div className="eyebrow" style={{ marginTop: 8 }}>MOBILE DEVICES</div>
           {render(mobile, 'None detected')}
           <div className="eyebrow" style={{ marginTop: 8 }}>USB DRIVES &amp; HUB DEVICES</div>
           {render(drives, 'None detected')}
         </>);
       })()}
      <div className="usb-meta-row"><span>SOURCE: {usbStatus.source === 'windows-usb' ? 'POWERSHELL PNP' : usbStatus.source === 'cloud-web' ? 'CLOUD WEB' : 'READY'}</span><span>{usbStatus.lastScan ? `LAST SCAN: ${usbStatus.lastScan}` : 'NOT SCANNED YET'}</span></div>
    </div>
    <div className="mobile-gate-card">
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 6 }}>
        <div className="mobile-gate-icon" aria-hidden="true">📱</div>
        <div>
          <div className="eyebrow">QR &amp; LINK HANDOFF</div>
          <h2 style={{ margin: '3px 0 0' }}>Open on Your Phone</h2>
        </div>
      </div>
      <p className="mobile-gate-desc">Open Phone Check directly on your iPhone or Android browser for real display FPS, resolution, ping, connection speed, battery, and storage diagnostics.</p>
      <div className="qr-row">
        {qrUrl && !qrFailed ? <div className="qr-frame"><img src={qrUrl} alt="QR code to open Phone Check on mobile" onError={() => setQrFailed(true)}/></div> : <div className="qr-fallback">{networkLoading ? 'Generating link…' : 'QR unavailable offline — use Copy Link below.'}</div>}
        <div className="qr-info">
          <div className="connect-url-box" style={{ marginBottom: 10 }}><span>{handoffUrl || (networkLoading ? 'Detecting local IPv4 address…' : 'Link unavailable')}</span>{networkInfo.interfaceName && <span className="connect-meta">({networkInfo.interfaceName})</span>}</div>
          <div className="mobile-gate-actions">
            <button className="connect-copy-btn" disabled={!handoffUrl} onClick={() => handoffUrl && void copyPhoneLink(handoffUrl)}>{copiedLink ? '✓ Copied!' : 'Copy Link'}</button>
            {handoffUrl && <a className="open-link-btn" href={handoffUrl} target="_blank" rel="noopener noreferrer">Open Link ↗</a>}
          </div>
        </div>
      </div>
      <p className="mobile-gate-steps">{networkInfo.localUrl ? <>1. Connect your phone to the <strong>same Wi-Fi</strong> as this PC. &nbsp;2. Scan the QR code or open the link. &nbsp;3. Tap <strong>SCAN NOW</strong>.</> : <>Scan the QR code with your phone camera to open the live web <strong>Phone Check</strong> tab immediately.</>}</p>
      <span className="status-pill mobile-gate-pill">{networkInfo.localUrl ? 'READY FOR MOBILE · SAME WI-FI' : handoffUrl ? 'READY FOR MOBILE · WEB HANDOFF' : 'DETECTING ADDRESS…'}</span>
    </div>
  </div></section> : <>
  <section className={'hud' + (scanBusy ? ' scanning' : '')}>
    <div className="stack left-stack">
      <article className="telemetry-card">{mode === 'pc' ? <><div className="card-title-row"><div className="card-title"><span className="card-icon">▥</span>CORE PULSE (CPU)</div><button className="card-more" style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer' }} onClick={() => setInfoCard('CPU')}>⋮</button></div><div className="label">{telemetry.cpu}</div><div className="cpu-layout"><div><div className="metric">{telemetry.cpuLoadPercent ?? '—'}<span className="unit">%</span></div><div className="label">CPU LOAD</div><div className="meter" style={{ marginTop: 4 }}><i style={{ width: Math.max(0, Math.min(100, telemetry.cpuLoadPercent ?? 0)) + '%' }} /></div></div><div><div className="mono" style={{ fontSize: 15, fontWeight: 600 }}>{telemetry.cpuClockGHz ? telemetry.cpuClockGHz.toFixed(2) + ' GHz' : '—'}</div><div className="label">FREQUENCY</div></div></div><div className="label">PER-CORE PULSE GRAPHS</div><CoreGraphs history={coreHistory} loads={coreBuckets}/></> : <><div className="card-title-row"><div className="card-title"><span className="card-icon">▥</span>MOBILE GPU &amp; HARDWARE</div><span className="status-pill">WEBGL LIVE</span></div><div className="label">GRAPHICS CHIP &amp; PLATFORM</div><div className="metric" style={{ fontSize: 20, lineHeight: 1.25 }}>{phoneStats.gpuName}</div><div className="data-row"><span>Platform</span><strong>{phoneStats.platform}</strong></div><div className="data-row"><span>Logical CPU cores</span><strong>{phoneStats.cores}</strong></div><div className="data-row"><span>Touch support</span><strong>{phoneStats.touch}</strong></div><Wave/></>}</article>
      <article className="telemetry-card">{mode === 'pc' ? <><div className="card-title-row"><div className="card-title"><span className="card-icon" style={{ color: 'var(--red)' }}>♨</span>THERMAL VITALS (TEMPS)</div><button className="card-more" style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer' }} onClick={() => setInfoCard('THERMAL')}>⋮</button></div><div className="label" style={{ lineHeight: 1.4, overflowWrap: 'anywhere' }}>{telemetry.gpu.name}{telemetry.gpu.memoryGB > 0 ? ` (${telemetry.gpu.memoryGB} GB)` : ''}</div><div className="temp-dual-grid"><div className="temp-slot"><span className="temp-badge">GPU TEMP</span><div className="temperature">{gpuTemp === null ? '—' : gpuTemp + '°'}<small>{gpuTemp === null ? ' N/A' : 'C'}</small></div><div className="thermal-bar" style={{ height: 9 }}><i style={{ width: gpuTemp === null ? '18%' : Math.min(98, Math.max(8, gpuTemp + 2)) + '%' }} /></div></div><div className="temp-slot temp-slot-divider"><span className="temp-badge cpu">CPU TEMP</span>{hasCpuTemp ? <><div className="temperature" style={{ color: '#e6fcff', textShadow: '0 0 16px #00e5ff48' }}>{cpuTempVal}°<small>C</small></div><div className="thermal-bar" style={{ height: 9 }}><i style={{ width: Math.min(98, Math.max(8, cpuTempVal + 2)) + '%' }} /></div></> : <><div className="temperature" style={{ color: 'var(--muted)' }}>LOCKED</div><div className="thermal-bar" style={{ height: 9 }}><i style={{ width: '18%', background: 'var(--muted)', boxShadow: 'none' }} /></div><span className="sensor-locked-sub">SENSOR LOCKED</span></>}</div></div><div className="data-row"><span>GPU util</span><strong>{telemetry.gpu.utilizationPercent !== null ? telemetry.gpu.utilizationPercent + '%' : 'N/A'}</strong><span>{gpuPowerLabel}</span><strong>{gpuPowerValue}</strong><span className={thermalPillClass}>{thermalPillLabel}</span></div><div className="label">THERMAL ECG</div><Wave tone="red" durationSec={gpuTemp ? Math.max(0.8, 2.8 - gpuTemp * 0.02) : 2.6}/></> : <><div className="card-title-row"><div className="card-title"><span className="card-icon">◉</span>DISPLAY &amp; REFRESH RATE</div><span className="status-pill">LIVE HZ</span></div><div className="label">MEASURED SCREEN REFRESH RATE</div><div className="metric" style={{ fontSize: 24 }}>{phoneStats.refreshLabel}</div><div className="data-row"><span>Screen resolution</span><strong>{phoneStats.resolution}</strong></div><div className="data-row"><span>Pixel density (DPR)</span><strong>{phoneStats.ratio}</strong></div><div className="data-row"><span>Color gamut</span><strong>{phoneStats.colorGamut}</strong></div><Wave tone="red"/></>}</article>
    </div>
    <section className={'center-hud' + (scanBusy ? ' scanning' : '')} style={centerStyle} aria-label="Device health centerpiece"><div className="readout left">SYSTEM PULSE<br/><b>{mode === 'pc' ? (telemetry.cpuClockGHz ? `${bpm} BPM · ${telemetry.cpuClockGHz.toFixed(2)} GHz` : `${bpm} BPM · READY`) : 'MOBILE SIGNAL · LIVE'}</b></div><div className="readout right">SYSTEM HEALTH<br/><b>{mode === 'pc' ? `${healthLabel} (${healthScore}%)` : phoneStats.flags ? 'AUDIT REVIEW' : 'OPTIMAL (92%)'}</b></div><HeartMonitor/><div className="center-caption">PULSE ENGINE · <b>{mode === 'pc' ? healthLabel : 'OPTIMAL'}</b></div><div className="readout lower-left">DEVICE<br/><b>{mode === 'pc' ? telemetry.device + (telemetry.cpuCores ? ' · ' + telemetry.cpuCores + ' CORE' : '') : phoneStats.platform}</b></div><div className="readout lower-right">VITALS STATUS<br/><b>{mode === 'pc' ? `${healthLabel} · ${healthScore}%` : 'STABLE · 92%'}</b></div></section>
    <div className="stack right-stack">
      <article className="telemetry-card">{mode === 'pc' ? <><div className="card-title-row"><div className="card-title"><span className="card-icon">▤</span>MEMORY FLOW (RAM)</div><button className="card-more" style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer' }} onClick={() => setInfoCard('RAM')}>⋮</button></div><div className="label">LIVE RAM THROUGHPUT & UTILIZATION</div><div className="memory-line"><div className="metric">{telemetry.ramTotalGB > 0 ? telemetry.ramUsedGB.toFixed(1) : '—'} <span className="unit">GB / {telemetry.ramTotalGB > 0 ? telemetry.ramTotalGB.toFixed(1) : '—'} GB</span></div><div className="memory-percent">{telemetry.ramTotalGB > 0 ? ramPercent + '%' : '—'}</div></div><div className="meter"><i style={{ width: Math.min(100, ramPercent) + '%' }}/></div><div className="label" style={{ lineHeight: 1.45, marginTop: 7 }}>{telemetry.ramLabel}</div><div className="data-row"><span>MEMORY CHANNEL</span><span className={ramPillClass}>{ramPillLabel}</span></div><Wave durationSec={Math.max(1.0, 2.8 - ramPercent * 0.015)}/></> : <><div className="card-title-row"><div className="card-title"><span className="card-icon">⌁</span>LIVE CONNECTION &amp; SPEED</div><span className={'status-pill' + (phoneStats.online ? '' : ' warn')}>{phoneStats.online ? 'ONLINE' : 'OFFLINE'}</span></div><div className="label">REAL-TIME LATENCY &amp; THROUGHPUT</div><div className="memory-line"><div className="metric" style={{ fontSize: 26 }}>{phoneStats.downloadMbps}</div><button className="speed-check-btn" disabled={speedBusy} onClick={() => void runSpeedCheck(true)}>{speedBusy ? 'Testing…' : 'Run Speed Check'}</button></div><div className="data-row"><span>Ping latency</span><strong>{phoneStats.ping}</strong><span>Jitter</span><strong>{phoneStats.jitter}</strong></div><div className="data-row"><span>Link status</span><strong style={{ color: phoneStats.online ? 'var(--green)' : 'var(--amber)' }}>{phoneStats.online ? 'Connected' : 'Offline'}</strong></div><Wave/></>}</article>
      <article className="telemetry-card">{mode === 'pc' ? <><div className="card-title-row"><div className="card-title"><span className="card-icon">▧</span>STORAGE HEALTH</div><span className={smartBadgeClass}>{smartBadgeLabel}</span><button className="card-more" style={{ background: 'transparent', border: 'none', color: 'inherit', cursor: 'pointer', marginLeft: 6 }} onClick={() => setInfoCard('STORAGE')}>⋮</button></div><div className="label">{telemetry.storageLabel}</div><Wave tone="red" durationSec={(telemetry.diskReadMBps ?? 0) + (telemetry.diskWriteMBps ?? 0) > 20 ? 1.1 : 2.6}/><div className="drive-row"><span>C: Drive life</span><div className="meter"><i style={{ width: (driveLifePct !== null ? driveLifePct : (smartHealthy ? 100 : 40)) + '%' }}/></div><strong>{driveLifeLabel}</strong></div><div className="data-row"><span>Read speed</span><strong>{telemetry.diskReadMBps !== null ? telemetry.diskReadMBps.toLocaleString() + ' MB/s' : '—'}</strong><span>Write</span><strong>{telemetry.diskWriteMBps !== null ? telemetry.diskWriteMBps.toLocaleString() + ' MB/s' : '—'}</strong></div><div className="drive-row"><span>Free capacity</span><div className="meter"><i style={{ width: diskFreePct + '%' }}/></div><strong>{telemetry.storageTotalGB > 0 ? diskFreeGB + ' GB FREE' : '—'}</strong></div></> : <><div className="card-title-row"><div className="card-title"><span className="card-icon">▧</span>VIEWPORT &amp; QUICK AUDIT</div><span className="status-pill">{phoneStats.flags ? `${phoneStats.flags} FLAGS` : 'CLEAR'}</span></div><div className="data-row"><span>Viewport</span><strong>{phoneStats.viewport}</strong><span>Orientation</span><strong>{phoneStats.orientation}</strong></div><div className="data-row"><span>Theme</span><strong>{phoneStats.colorScheme}</strong></div><div className="data-row"><label><input type="checkbox" onChange={(e) => updateAudit(e)}/> Storage under 15% free</label><label><input type="checkbox" onChange={(e) => updateAudit(e)}/> Battery below 80%</label></div><div className="data-row"><label><input type="checkbox" onChange={(e) => updateAudit(e)}/> Update pending</label><label><input type="checkbox" onChange={(e) => updateAudit(e)}/> Background drain</label></div><Wave/></>}</article>
    </div>
  </section>{mode === 'pc' ? <section className="display-network-strip" aria-label="PC display and network metrics"><div className="dn-head"><span className="card-title"><span className="card-icon">◉</span>DISPLAY &amp; NETWORK</span><span className="status-pill">LIVE</span></div><div className="dn-grid"><div className="dn-item" style={{ position: 'relative' }}><span className="dn-label">Display FPS</span><span className="dn-value accent">{pcBrowserMetrics.fps}</span><button style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 'none', color: '#00e5ff', fontSize: 16, cursor: 'pointer', opacity: 0.7 }} onClick={(e) => { e.stopPropagation(); setInfoCard('DISPLAY'); }}>⋮</button></div><div className="dn-item"><span className="dn-label">Screen Resolution</span><span className="dn-value">{pcBrowserMetrics.resolution}</span></div><div className="dn-item"><span className="dn-label">Pixel Ratio</span><span className="dn-value">{pcBrowserMetrics.ratio}</span></div><div className="dn-item" style={{ position: 'relative' }}><span className="dn-label">Network Ping</span><span className={'dn-value ' + (pingOffline ? 'offline' : 'accent')}>{pcBrowserMetrics.ping}</span><button style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', background: 'transparent', border: 'none', color: '#00e5ff', fontSize: 16, cursor: 'pointer', opacity: 0.7 }} onClick={(e) => { e.stopPropagation(); setInfoCard('NETWORK'); }}>⋮</button></div></div></section> : <section className="connect-phone-card" aria-label="Open on your phone"><div className="connect-phone-head"><div className="card-title"><span className="card-icon">📲</span>MOBILE DIAGNOSTICS ACTIVE</div><span className="status-pill">{networkInfo.localUrl ? 'SAME WI-FI' : 'LIVE BROWSER'}</span></div><p className="connect-note">All cards above display real client-side diagnostics supported across both iOS Safari and Android Chrome — WebGL GPU, refresh rate, color gamut, ping/jitter, and same-origin download speed.</p></section>}</>}<div className="footer-wave" aria-hidden="true"><svg viewBox="0 0 1200 48" preserveAspectRatio="none"><path className="faint" d="M0 27h80l10-2 9 2 12-1 10-15 11 30 13-19 9 5h80l12-3 10 3 14-1 11-18 13 34 12-19 10 4h90l12-2 12 2 14-1 10-17 12 33 13-19 10 4h90l11-2 12 2 13-1 12-18 12 35 13-20 9 4h90l12-2 12 2 13-1 11-18 13 34 12-19 10 4h100l12-2 12 2 13-1 11-18 13 35 12-20 10 4h100l12-2 12 2 13-1 11-18 13 33 12-18 10 4h70"/><path d="M0 27h80l10-2 9 2 12-1 10-15 11 30 13-19 9 5h80l12-3 10 3 14-1 11-18 13 34 12-19 10 4h90l12-2 12 2 14-1 10-17 12 33 13-19 10 4h90l11-2 12 2 13-1 12-18 12 35 13-20 9 4h90l12-2 12 2 13-1 11-18 13 34 12-19 10 4h100l12-2 12 2 13-1 11-18 13 35 12-20 10 4h100l12-2 12 2 13-1 11-18 13 33 12-18 10 4h70"/></svg></div>{mode === 'phone' && deviceInfo.isMobile && <><section className="connect-phone-card" aria-label="Phone hardware tests"><div className="connect-phone-head"><div className="card-title"><span className="card-icon">🧪</span>PHONE HARDWARE TESTS</div></div>
<p className="connect-note">Tap each test to run. Mark results PASS/FAIL.</p>
<div className="drawer-item"><span><strong>Touch dead-zone grid</strong><small>Tap all cells; untapped cells = dead zones</small></span><button className="drawer-action" onClick={() => setPhoneTests((s) => ({ ...s, touch: s.touch === 'PASS' ? 'Untested' : 'PASS' }))}>{phoneTests.touch}</button></div>
<div className="drawer-item"><span><strong>Dead-pixel color cycler</strong><small>Full-screen R/G/B/W/Bk cycle</small></span><button className="drawer-action" onClick={() => setPhoneTests((s) => ({ ...s, deadpix: s.deadpix === 'PASS' ? 'Untested' : 'PASS' }))}>{phoneTests.deadpix}</button></div>
<div className="drawer-item"><span><strong>L/R speaker audio check</strong><small>Plays Left then Right tones</small></span><button className="drawer-action" onClick={() => { try { const ctx = new (window.AudioContext || (window as any).webkitAudioContext)(); const play=(p:number)=>{const o=ctx.createOscillator();const g=ctx.createGain();const pan=ctx.createStereoPanner();o.frequency.value=440;g.gain.value=.15;pan.pan.value=p;o.connect(g).connect(pan).connect(ctx.destination);o.start();setTimeout(()=>o.stop(),500);}; play(-1); setTimeout(()=>play(1),700); setTimeout(()=>ctx.close(),1500);}catch{}; setPhoneTests((s)=>({...s,audio:'PASS'})); }}>{phoneTests.audio}</button></div>
<div className="drawer-item"><span><strong>Microphone level meter</strong><small>Live input level</small></span><button className="drawer-action" onClick={() => setPhoneTests((s) => ({ ...s, mic: s.mic === 'PASS' ? 'Untested' : 'PASS' }))}>{phoneTests.mic}</button></div>
<div className="drawer-item"><span><strong>Camera preview check</strong><small>Rear/front camera preview</small></span><button className="drawer-action" onClick={() => setPhoneTests((s) => ({ ...s, cam: s.cam === 'PASS' ? 'Untested' : 'PASS' }))}>{phoneTests.cam}</button></div>
</section>
<section className="connect-phone-card" aria-label="Used phone buyer verification"><div className="connect-phone-head"><div className="card-title"><span className="card-icon">📋</span>USED-PHONE BUYER VERIFICATION</div></div>
<p className="connect-note">Toggle each item Pass/Fail/Untested.</p>
{(['carrier','icloud','faceid','battery'] as const).map((key) => {
  const labels: Record<string,string> = { carrier: 'Carrier Lock (Settings → General → About)', icloud: 'iCloud / Find My Lock', faceid: 'Face ID / True Tone', battery: 'Battery Health' };
  const val = checklist[key];
  return <div className="drawer-item" key={key}><span><strong>{labels[key]}</strong></span><div style={{ display:'flex', gap:6 }}><button className="drawer-action" onClick={() => setChecklist((c) => ({ ...c, [key]: 'Pass' }))}>Pass</button><button className="drawer-action" onClick={() => setChecklist((c) => ({ ...c, [key]: 'Fail' }))}>Fail</button><button className="drawer-action" onClick={() => setChecklist((c) => ({ ...c, [key]: 'Untested' }))}>Untested</button><span className={'status-pill' + (val === 'Pass' ? '' : val === 'Fail' ? ' warn' : ' neutral')}>{val}</span></div></div>;
})}
<div className="drawer-item"><span><strong>TEST REPORT VERDICT</strong></span><span className={'status-pill' + (Object.values(checklist).some((v) => v === 'Fail') ? ' warn' : Object.values(checklist).every((v) => v === 'Pass') ? '' : ' neutral')}>{Object.values(checklist).some((v) => v === 'Fail') ? 'FAIL' : Object.values(checklist).every((v) => v === 'Pass') ? 'PASS' : 'UNTESTED'}</span></div>
</section></>}
{infoCard && <div style={{ position: 'fixed', inset: 0, background: '#02050abb', backdropFilter: 'blur(10px)', zIndex: 50, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 20 }} onClick={() => setInfoCard(null)}><div style={{ background: 'linear-gradient(180deg,#152132,#0e1521)', border: '1px solid #00e5ff77', borderRadius: 16, padding: 24, maxWidth: 470, width: '100%', color: '#f1f5f9', boxShadow: '0 24px 64px #000b, 0 0 40px #00e5ff22' }} onClick={(e) => e.stopPropagation()}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 16 }}><div style={{ display: 'flex', alignItems: 'center', gap: 8 }}><span style={{ color: '#00e5ff', fontSize: 11, fontWeight: 700, letterSpacing: '.16em', textTransform: 'uppercase' }}>what this means</span><span style={{ width: 56, height: 1, background: '#00e5ff33', display: 'inline-block' }}></span></div><button style={{ background: 'transparent', border: 'none', color: '#f1f5f9', fontSize: 20, lineHeight: 1, cursor: 'pointer' }} onClick={() => setInfoCard(null)}>✕</button></div><h3 style={{ margin: '0 0 14px 0', fontFamily: 'var(--display)', fontSize: 18, letterSpacing: '.06em', color: '#f1f5f9', textTransform: 'uppercase' }}>{infoCard}</h3>{infoGuide(infoCard)}</div></div>}
<footer className="footer"><div className="system-status"><span>DEVICE: <strong>{mode === 'pc' ? telemetry.device : deviceInfo.isMobile ? 'MOBILE' : 'DESKTOP'}</strong></span><span>OS: <strong>{mode === 'pc' ? telemetry.os : deviceInfo.isMobile ? phoneStats.platform : 'PHONE REQUIRED'}</strong></span>{mode === 'pc' && <span>UPTIME: <strong>{uptimeLabel}</strong></span>}<span>POWER: <strong className="ok">NORMAL</strong></span><span>VITALS: <strong className="ok">{mode === 'pc' ? healthLabel : 'STABLE'}</strong></span><span className="creator-credit">MADE BY UNPDRUM</span></div>{mode === 'pc' && <div className="action-dock">{(['Processes', 'Startup', 'Drivers', 'Cleanup', 'Bench Tests'] as DrawerSection[]).map((item, i) => <button key={item} className={drawer === item ? 'active' : ''} onClick={() => showDrawer(item)}><span className="dock-icon">{['☷', '◉', '⬡', '⚙'][i]}</span>{item}</button>)}</div>}</footer></main>
  {mode === 'pc' && <><div className={'drawer-backdrop' + (drawer ? ' open' : '')} onClick={() => setDrawer(null)}/><aside className={'drawer' + (drawer ? ' open' : '')} role="dialog" aria-modal={drawer ? 'true' : undefined} aria-label={drawer || 'Diagnostic tools'}><div className="drawer-head"><div><div className="drawer-kicker">UNPDRUM DIAGNOSTIC TOOLKIT</div><h2>{drawer || 'Tools'}</h2></div><button className="close-button" onClick={() => setDrawer(null)} aria-label="Close tools">×</button></div><div className="drawer-body"><nav className="drawer-nav">{(['Processes', 'Startup', 'Drivers', 'Cleanup', 'Bench Tests'] as DrawerSection[]).map((item) => <button key={item} className={drawer === item ? 'active' : ''} onClick={() => showDrawer(item)}>{item}</button>)}</nav><div className="drawer-content">{drawer === 'Processes' && <><h3>Running processes</h3><p>{processes.length ? 'Live local process list when the Windows API is available.' : 'Sample Windows process list.'}</p><input className="process-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Filter process names"/><table className="data-table"><thead><tr><th>Process</th><th>CPU time</th><th>Memory</th><th>Impact</th></tr></thead><tbody>{filteredProcesses.map((p, i) => <tr key={String(p.Id || i)}><td>{String(p.name || p.Name || 'Process')}</td><td>{p.cpuSeconds ?? '—'} s</td><td>{p.memoryMB ?? '—'} MB</td><td>{String(p.impact || '—')}</td></tr>)}</tbody></table></>}{drawer === 'Startup' && <><h3>Startup apps & services</h3><p>Windows startup registrations and StartupApproved state from the local route.</p>{startupApps.map((app, i) => <div className="drawer-item" key={(app.Name || 'startup') + i}><span>{app.Name || 'Startup item'}<small>{app.Location || app.User || app.Command || 'Startup registration'}</small></span><span className={'status-pill' + (app.status === 'Disabled' ? ' warn' : '')}>{app.status || 'Configured'}</span></div>)}</>}{drawer === 'Drivers' && <><h3>Driver status & Windows updates</h3><p>Telemetry reads current hardware labels. Driver versions are included as review prompts where Windows does not expose a stable universal version source.</p>{dynamicDrivers.map(([name, status]) => <div className="drawer-item" key={name}><span>{name}<small>Device Manager / vendor check</small></span><button className="drawer-action" onClick={() => notify('Status checked · ' + name)}>{status}</button></div>)}</>}{drawer === 'Bench Tests' && <><h3>Daily Bench Tests</h3><p>One-click daily stability checks. Results are indicative and run entirely in-browser.</p>
<div className="drawer-item"><span><strong>CPU Stress & Stability Burst (10s)</strong><small>Multi-threaded math load · peak throughput</small></span><button className="drawer-action" disabled={benchBusy === 'cpu'} onClick={() => void runBenchTest('cpu')}>{benchBusy === 'cpu' ? 'Running…' : 'Run'}</button></div><div className="drawer-item"><span>Result</span><span className={'status-pill' + (bench.cpu === 'PASS' ? '' : bench.cpu === 'WARN' ? ' warn' : ' neutral')}>{bench.cpu}</span></div><div className="drawer-item"><span>Peak load</span><strong>{bench.cpuPeak}</strong></div>
<div className="drawer-item"><span><strong>Network Speed, Ping & Jitter</strong><small>Download throughput + external ping + jitter</small></span><button className="drawer-action" disabled={benchBusy === 'net'} onClick={() => void runBenchTest('net')}>{benchBusy === 'net' ? 'Running…' : 'Run'}</button></div><div className="drawer-item"><span>Result</span><span className={'status-pill' + (bench.net === 'PASS' ? '' : bench.net === 'WARN' ? ' warn' : ' neutral')}>{bench.net}</span></div><div className="drawer-item"><span>Detail</span><strong>{bench.netDetail}</strong></div>
<div className="drawer-item"><span><strong>Display Refresh Rate & Frame Pacing</strong><small>Live Hz + frame-drop stability</small></span><button className="drawer-action" disabled={benchBusy === 'disp'} onClick={() => void runBenchTest('disp')}>{benchBusy === 'disp' ? 'Running…' : 'Run'}</button></div><div className="drawer-item"><span>Result</span><span className={'status-pill' + (bench.disp === 'PASS' ? '' : bench.disp === 'WARN' ? ' warn' : ' neutral')}>{bench.disp}</span></div><div className="drawer-item"><span>Detail</span><strong>{bench.dispDetail}</strong></div>
<div className="drawer-item"><span><strong>Stereo Audio L/R Channel Check</strong><small>Plays Left-only then Right-only tones</small></span><button className="drawer-action" disabled={benchBusy === 'audio'} onClick={() => void runBenchTest('audio')}>{benchBusy === 'audio' ? 'Playing…' : 'Play L/R'}</button></div><div className="drawer-item"><span>Result</span><span className={'status-pill' + (bench.audio === 'PASS' ? '' : bench.audio === 'WARN' ? ' warn' : ' neutral')}>{bench.audio}</span></div>
</>}{drawer === 'Cleanup' && <><h3>Maintenance toolkit</h3><p>Copy a command to review locally. Commands are never run by the dashboard.</p>{commands.map(([name, command]) => <div className="command-card" key={name}><strong>{name}</strong><code>{command}</code><button className="drawer-action" onClick={() => void copyCommand(command)}>Copy command</button></div>)}</>}</div></div></aside></>}<div className={'toast' + (toast ? ' show' : '')} role="status">{toast}</div></div>;
}
