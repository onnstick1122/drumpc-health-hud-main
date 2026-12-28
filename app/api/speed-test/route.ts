export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// 512 KB zero-filled payload for accurate same-origin download speed measurement (no external CORS dependency).
const PAYLOAD_BYTES = 512 * 1024;
const PAYLOAD = new Uint8Array(PAYLOAD_BYTES);

export async function GET() {
  return new Response(PAYLOAD, {
    status: 200,
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(PAYLOAD_BYTES),
      'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
      'Pragma': 'no-cache',
    },
  });
}
