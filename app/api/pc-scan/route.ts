import { getLocalNetworkInfo, getTelemetryManager } from '@/lib/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  const network = getLocalNetworkInfo(request);
  if (new URL(request.url).searchParams.get('network') === '1') {
    return Response.json({ network }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const manager = getTelemetryManager();
  const payload = await manager.getSnapshot(request);
  return Response.json(payload, { headers: { 'Cache-Control': 'no-store' } });
}
