import {
  buildWebPreviewPayload,
  getLocalNetworkInfo,
  getTelemetryManager,
  isWindowsLoopbackRequest,
  type ScanPayload,
} from '@/lib/telemetry';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PREVIEW_INTERVAL_MS = 1500;

export async function GET(request: Request) {
  const network = getLocalNetworkInfo(request);
  const encoder = new TextEncoder();

  if (!isWindowsLoopbackRequest(request)) {
    let closed = false;
    let timer: NodeJS.Timeout | null = null;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const send = () => {
          if (closed) return;
          try {
            const payload = buildWebPreviewPayload(network);
            controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
          } catch {
            cleanup();
          }
        };
        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (timer) {
            clearInterval(timer);
            timer = null;
          }
          try {
            controller.close();
          } catch {
            // Stream already closed.
          }
        };

        try {
          controller.enqueue(encoder.encode('retry: 2000\n\n'));
        } catch {
          cleanup();
          return;
        }
        send();
        timer = setInterval(send, PREVIEW_INTERVAL_MS);

        if (request.signal.aborted) {
          cleanup();
          return;
        }
        request.signal.addEventListener('abort', cleanup, { once: true });
      },
      cancel() {
        closed = true;
        if (timer) {
          clearInterval(timer);
          timer = null;
        }
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  }

  const manager = getTelemetryManager();
  let unsubscribe: (() => void) | null = null;
  let closed = false;
  let sentNetwork = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const safeSend = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
          unsubscribe?.();
          unsubscribe = null;
        }
      };

      const closeStream = () => {
        if (closed) return;
        closed = true;
        unsubscribe?.();
        unsubscribe = null;
        try {
          controller.close();
        } catch {
          // Stream already closed.
        }
      };

      safeSend('retry: 2000\n\n');

      unsubscribe = manager.subscribe((payload: ScanPayload) => {
        const out = sentNetwork ? payload : { ...payload, network };
        sentNetwork = true;
        safeSend(`data: ${JSON.stringify(out)}\n\n`);
      });

      if (request.signal.aborted) {
        closeStream();
        return;
      }
      request.signal.addEventListener('abort', closeStream, { once: true });
    },
    cancel() {
      closed = true;
      unsubscribe?.();
      unsubscribe = null;
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}
