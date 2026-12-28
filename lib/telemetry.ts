import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';

export type NetworkInfo = {
  localIp: string | null;
  localUrl: string | null;
  interfaceName: string | null;
};

export type GpuTelemetry = {
  name: string;
  temperatureC: number | null;
  utilizationPercent: number | null;
  memoryGB: number;
  powerW?: number | null;
  clockMHz?: number | null;
  available: boolean;
};

export type StorageHealth = {
  available: boolean;
  status: string | null;
  wear: number | null;
  lifePercent: number | null;
  temperatureC: number | null;
};

export type HardwareTelemetry = {
  device: string;
  os: string;
  cpu: string;
  cpuCores: number;
  cpuClockGHz: number;
  cpuLoadPercent: number | null;
  coreLoads: number[];
  cpuTempC: number | null;
  ramTotalGB: number;
  ramUsedGB: number;
  ramLabel: string;
  gpu: GpuTelemetry;
  storageTotalGB: number;
  storageUsedGB: number;
  storageLabel: string;
  storageHealth?: StorageHealth;
  diskReadMBps: number | null;
  diskWriteMBps: number | null;
  uptimeSeconds?: number;
};

export type ProcessRow = {
  name?: string;
  Name?: string;
  Id?: number;
  cpuSeconds?: number;
  memoryMB?: number;
  impact?: string;
  [key: string]: unknown;
};

export type StartupRow = {
  Name?: string;
  Command?: string;
  Location?: string;
  User?: string;
  status?: string;
  Status?: string;
};

export type ScanPayload = {
  source: string;
  sampledAt: string;
  network?: NetworkInfo;
  hardware: HardwareTelemetry;
  processes: ProcessRow[];
  startupApps: StartupRow[];
  sensorStatus: {
    cpuClock: boolean;
    disk: boolean;
    gpu: boolean;
    cpuLoad: boolean;
    cpuTemp: boolean;
    smart: boolean;
  };
};

type CpuSnapshot = os.CpuInfo[];
type Subscriber = (payload: ScanPayload) => void;

type WorkerState = {
  device: string;
  osName: string;
  cpuName: string;
  cpuCores: number;
  cpuClockGHz: number;
  cpuTempC: number | null;
  ramSpeedMTs?: number;
  ramTypeCode?: number;
  ramTotalVisibleKB?: number;
  gpuFallbackName: string;
  gpuFallbackMemGB: number;
  storageTotalGB: number;
  storageUsedGB: number;
  storageHealth: StorageHealth;
  diskReadMBps: number | null;
  diskWriteMBps: number | null;
  processes: ProcessRow[];
  startupApps: StartupRow[];
  gpuLive: GpuTelemetry | null;
};

const TICK_INTERVAL_MS = 1500;
const IDLE_SHUTDOWN_DELAY_MS = 4000;

const memoryTypeLabels: Record<number, string> = {
  20: 'DDR',
  21: 'DDR2',
  24: 'DDR3',
  26: 'DDR4',
  27: 'LPDDR',
  28: 'LPDDR2',
  29: 'LPDDR3',
  30: 'LPDDR4',
  34: 'DDR5',
  35: 'LPDDR5',
};

function formatOsFallback(): string {
  const type = os.type();
  if (type === 'Windows_NT') return 'Windows ' + os.release();
  return `${type} ${os.release()}`.trim();
}

function buildRamLabel(totalGB: number, usableGB: number, speedMTs?: number, typeCode?: number): string {
  const typeLabel = typeCode ? memoryTypeLabels[typeCode] : undefined;
  const spec = [typeLabel, speedMTs ? `${speedMTs} MT/s` : undefined].filter(Boolean).join(', ');
  const totalPart = `${totalGB.toFixed(1)} GB${typeLabel ? ' ' + typeLabel : ''}`;
  if (speedMTs) return `${totalPart} (${speedMTs} MT/s, ${usableGB.toFixed(1)} GB usable)`;
  if (spec) return `${totalPart} (${usableGB.toFixed(1)} GB usable)`;
  return `${totalGB.toFixed(1)} GB RAM (${usableGB.toFixed(1)} GB usable)`;
}

function resolvePcScanScript(): string | null {
  const candidates = [
    process.env.PC_SCAN_SCRIPT,
    process.env.PC_SCAN_PS1_PATH,
    path.join(process.cwd(), 'public', 'pc-scan.ps1'),
  ].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

export function getLocalNetworkInfo(request: Request): NetworkInfo {
  const interfaces = os.networkInterfaces();
  const candidates: Array<{ name: string; address: string; score: number }> = [];
  const skipPattern = /vethernet|hyper-v|wsl|vmware|virtualbox|vbox|docker|loopback|bluetooth|tailscale|zerotier|vpn|tun|tap/i;
  const wifiPattern = /wi-fi|wifi|wlan|wireless/i;
  for (const [name, list] of Object.entries(interfaces)) {
    if (!list || skipPattern.test(name)) continue;
    for (const info of list) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const addr = info.address;
      if (addr.startsWith('169.254.')) continue;
      const isPrivate = addr.startsWith('192.168.') || addr.startsWith('10.') || /^172\.(1[6-9]|2\d|3[0-1])\./.test(addr);
      if (!isPrivate) continue;
      let score = 0;
      if (wifiPattern.test(name)) score += 100;
      else if (/ethernet/i.test(name)) score += 50;
      if (addr.startsWith('192.168.')) score += 20;
      else if (addr.startsWith('10.')) score += 10;
      candidates.push({ name, address: addr, score });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return { localIp: null, localUrl: null, interfaceName: null };
  const hostHeader = request.headers.get('host') || '';
  const portMatch = hostHeader.match(/:(\d+)$/);
  const port = portMatch ? portMatch[1] : '3000';
  const proto = (request.headers.get('x-forwarded-proto') || 'http').split(',')[0].trim();
  const portSuffix = (proto === 'http' && port === '80') || (proto === 'https' && port === '443') ? '' : ':' + port;
  return { localIp: best.address, localUrl: `${proto}://${best.address}${portSuffix}`, interfaceName: best.name };
}

export function isWindowsLoopbackRequest(request: Request): boolean {
  const host = (request.headers.get('host') || '').split(':')[0].toLowerCase();
  const isLoopback = ['localhost', '127.0.0.1', '::1'].includes(host);
  return process.platform === 'win32' && isLoopback;
}

export function buildWebPreviewPayload(network?: NetworkInfo): ScanPayload {
  const t = Date.now() / 1000;
  const wave = (speed: number, phase = 0) => Math.sin(t * speed + phase);
  const cpuLoad = Math.round(28 + wave(0.75) * 14 + wave(1.9, 1.1) * 5);
  const coreLoads = Array.from({ length: 8 }, (_, i) => {
    const val = cpuLoad + wave(1.3 + i * 0.14, i * 0.9) * 16 + wave(2.4, i * 1.7) * 6;
    return Math.max(4, Math.min(96, Math.round(val)));
  });
  const cpuClockGHz = Math.round((3.85 + (cpuLoad / 100) * 1.25 + wave(0.5, 0.7) * 0.08) * 100) / 100;
  const cpuTempC = Math.round(49 + cpuLoad * 0.32 + wave(0.4, 2.2) * 2);
  const gpuUtil = Math.max(5, Math.min(98, Math.round(24 + wave(0.6, 0.4) * 18 + wave(1.4, 1.9) * 6)));
  const gpuTempC = Math.round(44 + gpuUtil * 0.31 + wave(0.35, 1.5) * 2);
  const gpuPowerW = Math.round((28 + gpuUtil * 0.95 + wave(0.5, 0.9) * 4) * 10) / 10;
  const gpuClockMHz = Math.round(1680 + gpuUtil * 9.5 + wave(0.45, 2.0) * 40);
  const ramTotalGB = 32;
  const ramUsedGB = Math.round((13.4 + wave(0.25, 0.3) * 0.8) * 10) / 10;
  const diskReadMBps = Math.max(0, Math.round((12 + Math.max(0, wave(1.1, 0.8)) * 68) * 10) / 10);
  const diskWriteMBps = Math.max(0, Math.round((6 + Math.max(0, wave(0.9, 2.4)) * 34) * 10) / 10);
  const previewUptimeSeconds = 15720 + Math.floor((Date.now() / 1000) % 3600);

  return {
    source: 'web-preview',
    sampledAt: new Date().toISOString(),
    network,
    hardware: {
      device: 'WORKSTATION-01',
      os: 'Windows 11 Pro (Preview)',
      cpu: '8-Core Desktop Processor',
      cpuCores: 8,
      cpuClockGHz,
      cpuLoadPercent: cpuLoad,
      coreLoads,
      cpuTempC,
      ramTotalGB,
      ramUsedGB,
      ramLabel: '32.0 GB DDR5 (Sample Preview)',
      gpu: {
        name: 'Dedicated Graphics GPU',
        temperatureC: gpuTempC,
        utilizationPercent: gpuUtil,
        memoryGB: 12,
        powerW: gpuPowerW,
        clockMHz: gpuClockMHz,
        available: true,
      },
      storageTotalGB: 1000,
      storageUsedGB: 412,
      storageLabel: '1000 GB Drive C: (412 GB used · sample)',
      storageHealth: {
        available: false,
        status: 'Healthy',
        wear: 4,
        lifePercent: 96,
        temperatureC: 36,
      },
      diskReadMBps,
      diskWriteMBps,
      uptimeSeconds: previewUptimeSeconds,
    },
    processes: [
      { name: 'chrome', Id: 7240, cpuSeconds: 24.6, memoryMB: 1536, impact: 'High' },
      { name: 'System', Id: 4, cpuSeconds: 18.1, memoryMB: 196, impact: 'Low' },
      { name: 'explorer', Id: 3108, cpuSeconds: 8.2, memoryMB: 248, impact: 'Low' },
      { name: 'Discord', Id: 10984, cpuSeconds: 6.3, memoryMB: 412, impact: 'Medium' },
      { name: 'NVIDIA Container', Id: 6680, cpuSeconds: 3.1, memoryMB: 142, impact: 'Low' },
      { name: 'Steam', Id: 9488, cpuSeconds: 2.2, memoryMB: 375, impact: 'Medium' },
    ],
    startupApps: [
      { Name: 'Discord', Location: 'User Run', status: 'Enabled' },
      { Name: 'Steam', Location: 'User Run', status: 'Enabled' },
      { Name: 'OneDrive', Location: 'User Run', status: 'Disabled' },
      { Name: 'Windows Security notification icon', Location: 'Machine Run', status: 'Enabled' },
    ],
    sensorStatus: {
      cpuClock: true,
      disk: true,
      gpu: true,
      cpuLoad: true,
      cpuTemp: true,
      smart: false,
    },
  };
}

function computeCpuDeltas(prev: CpuSnapshot, curr: CpuSnapshot): { totalLoad: number | null; coreLoads: number[] } {
  const coreLoads: number[] = [];
  let totalIdle = 0;
  let totalTicks = 0;
  const count = Math.min(prev.length, curr.length);
  for (let i = 0; i < count; i += 1) {
    const a = prev[i].times;
    const b = curr[i].times;
    const idle = Math.max(0, b.idle - a.idle);
    const total = Object.keys(b).reduce((sum, key) => sum + Math.max(0, b[key as keyof typeof b] - a[key as keyof typeof a]), 0);
    totalIdle += idle;
    totalTicks += total;
    const load = total > 0 ? Math.max(0, Math.min(100, Math.round((1 - idle / total) * 100))) : 0;
    coreLoads.push(load);
  }
  const totalLoad = totalTicks > 0 ? Math.max(0, Math.min(100, Math.round((1 - totalIdle / totalTicks) * 100))) : null;
  return { totalLoad, coreLoads };
}

function killChild(proc: ChildProcessWithoutNullStreams | null): void {
  if (!proc) return;
  try {
    proc.stdout.removeAllListeners();
    proc.stderr.removeAllListeners();
    proc.removeAllListeners();
    if (!proc.killed) proc.kill();
  } catch {
    // Process may already have exited.
  }
}

class LiveTelemetryManager {
  private subscribers = new Set<Subscriber>();
  private psWorker: ChildProcessWithoutNullStreams | null = null;
  private gpuWorker: ChildProcessWithoutNullStreams | null = null;
  private psBuffer = '';
  private gpuBuffer = '';
  private tickTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private prevCpus: CpuSnapshot = os.cpus();
  private lastCpuLoad: number | null = null;
  private lastCoreLoads: number[] = [];
  private nvidiaUnavailable = false;
  private psRestartCooldown = 0;
  private state: WorkerState = {
    device: os.hostname() || 'LOCAL PC',
    osName: formatOsFallback(),
    cpuName: os.cpus()[0]?.model?.trim() || 'Processor unavailable',
    cpuCores: os.cpus().length || 0,
    cpuClockGHz: os.cpus()[0]?.speed ? Math.round((os.cpus()[0].speed / 1000) * 100) / 100 : 0,
    cpuTempC: null,
    gpuFallbackName: '',
    gpuFallbackMemGB: 0,
    storageTotalGB: 0,
    storageUsedGB: 0,
    storageHealth: {
      available: false,
      status: null,
      wear: null,
      lifePercent: null,
      temperatureC: null,
    },
    diskReadMBps: null,
    diskWriteMBps: null,
    processes: [],
    startupApps: [],
    gpuLive: null,
  };

  public subscribe(listener: Subscriber): () => void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.subscribers.add(listener);
    this.ensureRunning();

    listener(this.buildPayload(true));

    return () => {
      this.subscribers.delete(listener);
      if (this.subscribers.size === 0 && !this.idleTimer) {
        this.idleTimer = setTimeout(() => {
          this.idleTimer = null;
          if (this.subscribers.size === 0) this.stop();
        }, IDLE_SHUTDOWN_DELAY_MS);
      }
    };
  }

  public async getSnapshot(request: Request): Promise<ScanPayload> {
    const network = getLocalNetworkInfo(request);
    if (!isWindowsLoopbackRequest(request)) {
      return buildWebPreviewPayload(network);
    }
    this.ensureRunning();
    if (this.lastCpuLoad === null) {
      this.prevCpus = os.cpus();
      await new Promise((resolve) => setTimeout(resolve, 160));
      const next = os.cpus();
      const deltas = computeCpuDeltas(this.prevCpus, next);
      this.prevCpus = next;
      this.lastCpuLoad = deltas.totalLoad;
      this.lastCoreLoads = deltas.coreLoads;
    }
    return { ...this.buildPayload(true), network };
  }

  public stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    killChild(this.psWorker);
    this.psWorker = null;
    this.psBuffer = '';
    killChild(this.gpuWorker);
    this.gpuWorker = null;
    this.gpuBuffer = '';
  }

  private ensureRunning(): void {
    if (process.platform !== 'win32') return;

    if (!this.tickTimer) {
      this.prevCpus = os.cpus();
      this.tickTimer = setInterval(() => {
        this.emitTick();
      }, TICK_INTERVAL_MS);
    }

    if (!this.psWorker && Date.now() > this.psRestartCooldown) {
      this.startPowerShellWorker();
    }

    if (!this.gpuWorker && !this.nvidiaUnavailable) {
      this.startNvidiaWorker();
    }
  }

  private startPowerShellWorker(): void {
    const scriptPath = resolvePcScanScript();
    if (!scriptPath) return;
    try {
      const child = spawn(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Stream', '-IntervalMs', String(TICK_INTERVAL_MS)],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      this.psWorker = child;
      this.psBuffer = '';

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        this.psBuffer += chunk;
        let idx = this.psBuffer.indexOf('\n');
        while (idx !== -1) {
          const line = this.psBuffer.slice(0, idx).trim();
          this.psBuffer = this.psBuffer.slice(idx + 1);
          if (line.startsWith('{')) this.handlePsMessage(line);
          idx = this.psBuffer.indexOf('\n');
        }
      });

      child.stderr.on('data', () => {
        // Ignore non-fatal PowerShell stderr noise.
      });

      child.on('error', () => {
        this.psWorker = null;
        this.psRestartCooldown = Date.now() + 8000;
      });

      child.on('close', () => {
        if (this.psWorker === child) {
          this.psWorker = null;
          this.psRestartCooldown = Date.now() + 5000;
        }
      });
    } catch {
      this.psWorker = null;
      this.psRestartCooldown = Date.now() + 8000;
    }
  }

  private startNvidiaWorker(): void {
    try {
      const child = spawn(
        'nvidia-smi.exe',
        ['--query-gpu=name,temperature.gpu,utilization.gpu,memory.total,power.draw,clocks.gr', '--format=csv,noheader,nounits', '-lms', String(TICK_INTERVAL_MS)],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      this.gpuWorker = child;
      this.gpuBuffer = '';

      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        this.gpuBuffer += chunk;
        let idx = this.gpuBuffer.indexOf('\n');
        while (idx !== -1) {
          const line = this.gpuBuffer.slice(0, idx).trim();
          this.gpuBuffer = this.gpuBuffer.slice(idx + 1);
          if (line) this.handleNvidiaLine(line);
          idx = this.gpuBuffer.indexOf('\n');
        }
      });

      child.stderr.on('data', () => {
        // Ignore transient stderr output.
      });

      child.on('error', () => {
        this.gpuWorker = null;
        this.nvidiaUnavailable = true;
      });

      child.on('close', () => {
        if (this.gpuWorker === child) {
          this.gpuWorker = null;
        }
      });
    } catch {
      this.gpuWorker = null;
      this.nvidiaUnavailable = true;
    }
  }

  private handlePsMessage(line: string): void {
    try {
      const msg = JSON.parse(line) as Record<string, unknown>;
      if (msg.type === 'meta') {
        if (typeof msg.device === 'string' && msg.device) this.state.device = msg.device;
        if (typeof msg.os === 'string' && msg.os) this.state.osName = msg.os;
        if (typeof msg.cpuName === 'string' && msg.cpuName) this.state.cpuName = msg.cpuName;
        if (typeof msg.cpuCores === 'number' && msg.cpuCores > 0) this.state.cpuCores = msg.cpuCores;
        if (typeof msg.cpuClockGHz === 'number' && msg.cpuClockGHz > 0) this.state.cpuClockGHz = msg.cpuClockGHz;
        if (typeof msg.ramSpeedMTs === 'number' && msg.ramSpeedMTs > 0) this.state.ramSpeedMTs = msg.ramSpeedMTs;
        if (typeof msg.ramTypeCode === 'number' && msg.ramTypeCode > 0) this.state.ramTypeCode = msg.ramTypeCode;
        if (typeof msg.ramTotalVisibleKB === 'number' && msg.ramTotalVisibleKB > 0) this.state.ramTotalVisibleKB = msg.ramTotalVisibleKB;
        if (typeof msg.gpuName === 'string' && msg.gpuName) this.state.gpuFallbackName = msg.gpuName;
        if (typeof msg.gpuMemoryGB === 'number' && msg.gpuMemoryGB > 0) this.state.gpuFallbackMemGB = msg.gpuMemoryGB;
      }

      if (typeof msg.cpuClockGHz === 'number' && msg.cpuClockGHz > 0) this.state.cpuClockGHz = msg.cpuClockGHz;
      if (typeof msg.cpuTempC === 'number' && Number.isFinite(msg.cpuTempC)) this.state.cpuTempC = msg.cpuTempC;
      else if (msg.cpuTempC === null) this.state.cpuTempC = null;

      if (typeof msg.diskReadMBps === 'number' && Number.isFinite(msg.diskReadMBps)) this.state.diskReadMBps = msg.diskReadMBps;
      if (typeof msg.diskWriteMBps === 'number' && Number.isFinite(msg.diskWriteMBps)) this.state.diskWriteMBps = msg.diskWriteMBps;

      if (msg.driveC && typeof msg.driveC === 'object') {
        const d = msg.driveC as { totalGB?: number; usedGB?: number };
        if (typeof d.totalGB === 'number' && d.totalGB > 0) this.state.storageTotalGB = d.totalGB;
        if (typeof d.usedGB === 'number' && d.usedGB >= 0) this.state.storageUsedGB = d.usedGB;
      }

      if (msg.storageHealth && typeof msg.storageHealth === 'object') {
        const s = msg.storageHealth as Partial<StorageHealth>;
        this.state.storageHealth = {
          available: Boolean(s.available),
          status: typeof s.status === 'string' ? s.status : null,
          wear: typeof s.wear === 'number' && Number.isFinite(s.wear) ? s.wear : null,
          lifePercent: typeof s.lifePercent === 'number' && Number.isFinite(s.lifePercent) ? s.lifePercent : null,
          temperatureC: typeof s.temperatureC === 'number' && Number.isFinite(s.temperatureC) ? s.temperatureC : null,
        };
      }

      if (Array.isArray(msg.processes)) {
        this.state.processes = msg.processes as ProcessRow[];
      }
      if (Array.isArray(msg.startupApps)) {
        this.state.startupApps = (msg.startupApps as StartupRow[]).map((item) => ({
          ...item,
          status: item.status || item.Status || 'Configured',
        }));
      }
    } catch {
      // Malformed line; skip cleanly.
    }
  }

  private handleNvidiaLine(line: string): void {
    const parts = line.split(',').map((s) => s.trim());
    if (parts.length < 4) return;
    const [name, temp, utilization, memory, power, clock] = parts;
    const parseNum = (val?: string) => {
      if (!val || /n\/a|not supported/i.test(val)) return NaN;
      return Number(val);
    };
    const tempNum = parseNum(temp);
    const utilNum = parseNum(utilization);
    const memNum = parseNum(memory);
    const powerNum = parseNum(power);
    const clockNum = parseNum(clock);
    this.state.gpuLive = {
      name: name || this.state.gpuFallbackName || 'NVIDIA GPU',
      temperatureC: Number.isFinite(tempNum) ? Math.round(tempNum) : null,
      utilizationPercent: Number.isFinite(utilNum) ? Math.round(utilNum) : null,
      memoryGB: Number.isFinite(memNum) && memNum > 0 ? Math.round((memNum / 1024) * 10) / 10 : this.state.gpuFallbackMemGB,
      powerW: Number.isFinite(powerNum) ? Math.round(powerNum * 10) / 10 : null,
      clockMHz: Number.isFinite(clockNum) ? Math.round(clockNum) : null,
      available: true,
    };
  }

  private emitTick(): void {
    if (this.subscribers.size === 0) return;
    if (!this.psWorker && Date.now() > this.psRestartCooldown) {
      this.startPowerShellWorker();
    }
    const payload = this.buildPayload(true);
    this.subscribers.forEach((fn) => {
      try {
        fn(payload);
      } catch {
        // Closed consumer; unsubscribed on abort.
      }
    });
  }

  private buildPayload(sampleCpu: boolean): ScanPayload {
    if (sampleCpu) {
      const nextCpus = os.cpus();
      const deltas = computeCpuDeltas(this.prevCpus, nextCpus);
      this.prevCpus = nextCpus;
      if (deltas.totalLoad !== null) {
        this.lastCpuLoad = deltas.totalLoad;
        this.lastCoreLoads = deltas.coreLoads;
      }
    }

    const totalBytes = os.totalmem();
    const freeBytes = os.freemem();
    const gb = (bytes: number) => Math.round((bytes / 1073741824) * 10) / 10;
    const ramTotalGB = gb(totalBytes);
    const ramUsedGB = Math.round(((totalBytes - freeBytes) / 1073741824) * 10) / 10;
    const usableGB = this.state.ramTotalVisibleKB ? Math.round((this.state.ramTotalVisibleKB / 1048576) * 10) / 10 : ramTotalGB;
    const ramLabel = buildRamLabel(ramTotalGB, usableGB, this.state.ramSpeedMTs, this.state.ramTypeCode);

    const gpu: GpuTelemetry = this.state.gpuLive
      ? this.state.gpuLive
      : {
          name: this.state.gpuFallbackName || 'Standard Display Adapter',
          temperatureC: null,
          utilizationPercent: null,
          memoryGB: this.state.gpuFallbackMemGB,
          powerW: null,
          clockMHz: null,
          available: false,
        };

    const storageLabel = this.state.storageTotalGB > 0
      ? `${this.state.storageTotalGB} GB Drive C: (${this.state.storageUsedGB} GB used)`
      : 'Drive C: unavailable';

    return {
      source: 'windows-local',
      sampledAt: new Date().toISOString(),
      hardware: {
        device: this.state.device,
        os: this.state.osName,
        cpu: this.state.cpuName,
        cpuCores: this.state.cpuCores,
        cpuClockGHz: this.state.cpuClockGHz,
        cpuLoadPercent: this.lastCpuLoad,
        coreLoads: this.lastCoreLoads,
        cpuTempC: this.state.cpuTempC,
        ramTotalGB,
        ramUsedGB,
        ramLabel,
        gpu,
        storageTotalGB: this.state.storageTotalGB,
        storageUsedGB: this.state.storageUsedGB,
        storageLabel,
        storageHealth: this.state.storageHealth,
        diskReadMBps: this.state.diskReadMBps,
        diskWriteMBps: this.state.diskWriteMBps,
        uptimeSeconds: Math.floor(os.uptime()),
      },
      processes: this.state.processes,
      startupApps: this.state.startupApps,
      sensorStatus: {
        cpuClock: this.state.cpuClockGHz > 0,
        disk: this.state.storageTotalGB > 0,
        gpu: gpu.available,
        cpuLoad: this.lastCpuLoad !== null,
        cpuTemp: this.state.cpuTempC !== null,
        smart: this.state.storageHealth.available,
      },
    };
  }
}

const globalRef = globalThis as typeof globalThis & {
  __drumTelemetryManager?: LiveTelemetryManager;
  __drumTelemetryCleanup?: () => void;
  __drumTelemetryHooksRegistered?: boolean;
};

export function getTelemetryManager(): LiveTelemetryManager {
  if (!globalRef.__drumTelemetryManager) {
    globalRef.__drumTelemetryManager = new LiveTelemetryManager();
  }
  if (!globalRef.__drumTelemetryHooksRegistered) {
    globalRef.__drumTelemetryHooksRegistered = true;
    const cleanup = () => {
      globalRef.__drumTelemetryManager?.stop();
    };
    globalRef.__drumTelemetryCleanup = cleanup;
    process.once('exit', cleanup);
    process.once('SIGINT', cleanup);
    process.once('SIGTERM', cleanup);
  }
  return globalRef.__drumTelemetryManager;
}
