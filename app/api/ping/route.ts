import net from 'node:net';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const TARGETS = [
  { host: '1.1.1.1', port: 443 },
  { host: '8.8.8.8', port: 443 },
];
const TIMEOUT_MS = 2200;

function tcpPing(host: string, port: number, timeoutMs = TIMEOUT_MS): Promise<number | null> {
  return new Promise((resolve) => {
    const started = performance.now();
    const socket = new net.Socket();
    let settled = false;

    const finish = (latencyMs: number | null) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(latencyMs);
    };

    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      finish(Math.max(1, Math.round(performance.now() - started)));
    });
    socket.once('timeout', () => finish(null));
    socket.once('error', () => finish(null));

    try {
      socket.connect(port, host);
    } catch {
      finish(null);
    }
  });
}

export async function GET() {
  for (const target of TARGETS) {
    const pingMs = await tcpPing(target.host, target.port);
    if (pingMs !== null) {
      return Response.json(
        { online: true, target: target.host, pingMs },
        { headers: { 'Cache-Control': 'no-store' } },
      );
    }
  }

  return Response.json(
    { online: false, target: null, pingMs: null },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
