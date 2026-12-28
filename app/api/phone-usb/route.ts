import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { isWindowsLoopbackRequest } from '@/lib/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const execFileAsync = promisify(execFile);

export type UsbMobileDevice = {
  name: string;
  class: string;
  status: string;
  manufacturer: string;
  kind: 'Apple' | 'Android' | 'MTP / Portable';
  instanceId: string;
  model?: string;
  osVersion?: string;
  serial?: string;
  batteryHealth?: string;
  appCount?: number;
};

const usbScanScript = [
  "$ErrorActionPreference='SilentlyContinue'",
  "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)",
  "$pattern='iPhone|iPad|iPod|Apple Mobile|Android|ADB|MTP|Galaxy|Samsung.*Mobile|Pixel|OnePlus|Xiaomi|Redmi|POCO|Motorola|Huawei|HONOR|Nothing Phone|Nokia|Sony Xperia|LG Mobile|ASUS.*Phone'",
  "$devs=@(Get-PnpDevice -PresentOnly | Where-Object { ($_.FriendlyName -match $pattern -or $_.InstanceId -match 'VID_05AC|VID_04E8|VID_18D1|VID_2717|VID_2A70|VID_22B8|VID_12D1|VID_0FCE|VID_1004|VID_0BB4|VID_2C7C|MI_00.*MTP' -or $_.Class -eq 'WPD' -or $_.Class -eq 'AndroidUsbDeviceClass') -and $_.FriendlyName -notmatch 'Volume|Generic volume|Card Reader|USB Drive|Mass Storage|Flash Disk|SDHC|SDXC' } | Select-Object -Unique FriendlyName,Class,Status,Manufacturer,InstanceId | ForEach-Object {",
  "  $n = if ($_.FriendlyName) { [string]$_.FriendlyName } else { 'USB Mobile Device' }",
  "  $id = if ($_.InstanceId) { [string]$_.InstanceId } else { '' }",
  "  $kind = if ($n -match 'iPhone|iPad|iPod|Apple' -or $id -match 'VID_05AC') { 'Apple' } elseif ($n -match 'Android|ADB|Galaxy|Samsung|Pixel|OnePlus|Xiaomi|Redmi|POCO|Motorola|Huawei|HONOR|Nothing|Nokia|Xperia' -or $id -match 'VID_04E8|VID_18D1|VID_2717|VID_2A70|VID_22B8|VID_12D1|VID_0FCE|VID_1004|VID_0BB4' -or $_.Class -eq 'AndroidUsbDeviceClass') { 'Android' } else { 'MTP / Portable' }",
  "  [pscustomobject]@{ name=$n; class=[string]$_.Class; status=[string]$_.Status; manufacturer=$(if ($_.Manufacturer) { [string]$_.Manufacturer } else { 'Unknown' }); kind=$kind; instanceId=$id }",
  "})",
  "ConvertTo-Json -InputObject $devs -Compress -Depth 3",
].join('; ');

async function tryExec(cmd: string, args: string[], timeout = 8000): Promise<string> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024, encoding: 'utf8' });
    return String(stdout || '');
  } catch {
    return '';
  }
}

async function deepScan(): Promise<{ serial: string; model?: string; osVersion?: string; serialNumber?: string; batteryHealth?: string; appCount?: number; source: 'adb' | 'idevice' }[]> {
  const out: { serial: string; model?: string; osVersion?: string; serialNumber?: string; batteryHealth?: string; appCount?: number; source: 'adb' | 'idevice' }[] = [];
  // adb
  const adbVer = await tryExec('adb', ['version'], 4000);
  if (adbVer) {
    const devicesOut = await tryExec('adb', ['devices', '-l'], 6000);
    const serials = devicesOut.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('List of devices') && /\sdevice\b/.test(l)).map((l) => l.split(/\s+/)[0]);
    for (const serial of serials) {
      const model = (await tryExec('adb', ['-s', serial, 'shell', 'getprop', 'ro.product.model'], 4000)).trim();
      const osVersion = (await tryExec('adb', ['-s', serial, 'shell', 'getprop', 'ro.build.version.release'], 4000)).trim();
      const batteryRaw = await tryExec('adb', ['-s', serial, 'shell', 'dumpsys', 'battery'], 5000);
      const levelMatch = batteryRaw.match(/level:\s*(\d+)/);
      const healthMatch = batteryRaw.match(/health:\s*(\d+)/);
      const healthMap: Record<string, string> = { '1': 'Unknown', '2': 'Good', '3': 'Overheat', '4': 'Dead', '5': 'Over voltage', '6': 'Cold', '7': 'Warm' };
      const batteryHealth = healthMatch ? `${healthMap[healthMatch[1]] || 'Unknown'}${levelMatch ? ` · ${levelMatch[1]}%` : ''}` : (levelMatch ? `${levelMatch[1]}%` : undefined);
      const pkgOut = await tryExec('adb', ['-s', serial, 'shell', 'pm', 'list', 'packages'], 8000);
      const appCount = pkgOut ? pkgOut.split(/\r?\n/).filter((l) => l.startsWith('package:')).length : undefined;
      out.push({ serial, model: model || undefined, osVersion: osVersion || undefined, serialNumber: serial, batteryHealth, appCount, source: 'adb' });
    }
  }
  // idevice
  const idevVer = await tryExec('ideviceinfo', ['-h'], 4000);
  if (idevVer || (await tryExec('ideviceinfo', [], 4000))) {
    const info = await tryExec('ideviceinfo', [], 8000);
    if (info) {
      const get = (key: string) => {
        const m = info.match(new RegExp('^' + key + ':\\s*(.+)$', 'm'));
        return m ? m[1].trim() : undefined;
      };
      const serialNumber = get('SerialNumber') || get('UniqueDeviceID');
      const model = get('ProductType') || get('DeviceName');
      const osVersion = get('ProductVersion');
      const battery = get('BatteryCurrentCapacity');
      const health = get('BatteryHealth') || get('BatteryHealthMetric');
      // app count via ideviceinstaller
      let appCount: number | undefined;
      const apps = await tryExec('ideviceinstaller', ['-l'], 8000);
      if (apps) appCount = apps.split(/\r?\n/).filter((l) => l.trim() && !/^CFBundle|Total:/i.test(l)).length;
      out.push({ serial: serialNumber || 'ios', model, osVersion, serialNumber, batteryHealth: health || (battery ? `${battery}%` : undefined), appCount, source: 'idevice' });
    }
  }
  return out;
}

export async function GET(request: Request) {
  const sampledAt = new Date().toISOString();

  if (!isWindowsLoopbackRequest(request)) {
    return Response.json(
      {
        available: false,
        source: 'cloud-web',
        sampledAt,
        devices: [] as UsbMobileDevice[],
        deepDetails: [] as Awaited<ReturnType<typeof deepScan>>,
      },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let devices: UsbMobileDevice[] = [];
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', usbScanScript],
      { windowsHide: true, timeout: 6500, maxBuffer: 512 * 1024, encoding: 'utf8' },
    );
    const raw = String(stdout).trim();
    const parsed = raw ? JSON.parse(raw) : [];
    devices = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
  } catch {
    devices = [];
  }

  const deep = await deepScan();
  // attach deep details to devices by kind/source
  const adbDetails = deep.filter((d) => d.source === 'adb');
  const iosDetails = deep.filter((d) => d.source === 'idevice');
  let ai = 0, ii = 0;
  devices = devices.map((dev) => {
    if (dev.kind === 'Apple' && ii < iosDetails.length) {
      const d = iosDetails[ii++];
      return { ...dev, model: d.model, osVersion: d.osVersion, serial: d.serialNumber, batteryHealth: d.batteryHealth, appCount: d.appCount };
    }
    if (dev.kind === 'Android' && ai < adbDetails.length) {
      const d = adbDetails[ai++];
      return { ...dev, model: d.model, osVersion: d.osVersion, serial: d.serialNumber, batteryHealth: d.batteryHealth, appCount: d.appCount };
    }
    return dev;
  });

  const source = devices.length >= 0 ? 'windows-usb' : 'windows-usb';
  return Response.json(
    {
      available: true,
      source: 'windows-usb',
      sampledAt,
      devices,
      deepDetails: deep,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
