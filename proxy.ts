import { type NextRequest, NextResponse } from 'next/server'

// TEMPORARY GLOBAL MAINTENANCE GATE.
// Keep the existing application, authentication, routing, and API code below intact.
// Set MAINTENANCE_MODE to false only when the owner explicitly authorizes reopening.
const MAINTENANCE_MODE = true

const MAINTENANCE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
    <meta name="robots" content="noindex, nofollow" />
    <title>503 Service Temporarily Unavailable</title>
    <style>
      *, *::before, *::after { box-sizing: border-box; }
      html, body {
        width: 100%;
        height: 100%;
        margin: 0;
        overflow: hidden;
        background: #fff;
        color: #000;
      }
      body {
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      main {
        display: flex;
        width: 100%;
        min-height: 100vh;
        min-height: 100dvh;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: clamp(1.5rem, 3.2vh, 3rem);
        padding: 1rem 0.75rem;
        overflow: hidden;
        text-align: center;
      }
      h1 {
        margin: 0;
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: clamp(12rem, 30vw, 20rem);
        font-weight: 700;
        letter-spacing: -0.065em;
        line-height: 0.82;
      }
      p {
        margin: 0;
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
        font-size: clamp(0.9rem, 4.7vw, 3rem);
        font-weight: 400;
        letter-spacing: -0.045em;
        line-height: 1.2;
        white-space: nowrap;
      }
      @media (max-width: 420px) {
        main { gap: 1.75rem; }
        h1 { font-size: clamp(10rem, 30vw, 12rem); }
        p { font-size: clamp(0.85rem, 4.55vw, 1.2rem); letter-spacing: -0.055em; }
      }
    </style>
  </head>
  <body>
    <main>
      <h1>503</h1>
      <p>Service Temporarily Unavailable</p>
    </main>
  </body>
</html>`

// In-memory rate limit store per edge instance.
// Each serverless invocation gets its own process, so this caps
// burst abuse within a single invocation window, not globally.
// For global rate limiting, pair with Upstash Redis in production.
const rateLimitMap = new Map<string, { count: number; resetAt: number }>()

// Route-specific limits: [maxRequests, windowMs]
const LIMITS: Record<string, [number, number]> = {
  '/api/auth':     [10, 60_000],   // 10 auth attempts / min per IP
  '/api/checkout': [20, 60_000],   // 20 checkout calls / min per IP
  '/api/ai':       [15, 60_000],   // 15 AI search calls / min per IP
}

const DEFAULT_LIMIT: [number, number] = [120, 60_000] // 120 req / min per IP

function getIp(req: NextRequest): string {
  return (
    req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    req.headers.get('x-real-ip') ||
    'unknown'
  )
}

function isRateLimited(ip: string, path: string): { limited: boolean; remaining: number; resetAt: number } {
  const [max, windowMs] = Object.entries(LIMITS).find(([prefix]) => path.startsWith(prefix))?.[1] ?? DEFAULT_LIMIT
  const key = `${ip}:${path.split('/').slice(0, 3).join('/')}`
  const now = Date.now()
  const entry = rateLimitMap.get(key)

  if (!entry || now > entry.resetAt) {
    rateLimitMap.set(key, { count: 1, resetAt: now + windowMs })
    return { limited: false, remaining: max - 1, resetAt: now + windowMs }
  }

  entry.count++
  const remaining = Math.max(0, max - entry.count)
  return { limited: entry.count > max, remaining, resetAt: entry.resetAt }
}

export function proxy(request: NextRequest) {
  if (MAINTENANCE_MODE) {
    return new NextResponse(MAINTENANCE_HTML, {
      status: 503,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate',
        'X-Robots-Tag': 'noindex, nofollow',
        'Retry-After': '3600',
      },
    })
  }

  const hostname = request.headers.get('host') || ''
  const { pathname } = request.nextUrl

  // Hostname-based portal routing for account-owned subdomains.
  // Only rewrite root requests to the portal; let other paths through (e.g., /admin/*, /api/*)
  const isAdminHost = hostname.startsWith('admin.') || hostname === 'bigcat-admin-portal.vercel.app'
  const isAgentHost = hostname.startsWith('agent.') || hostname === 'bigcat-agent-portal.vercel.app'

  if ((isAdminHost || isAgentHost) && pathname === '/') {
    const url = request.nextUrl.clone()
    url.pathname = isAdminHost ? '/admin-portal' : '/agent-portal'
    return NextResponse.rewrite(url)
  }

  // --- Rate limiting (API routes only) ---
  if (pathname.startsWith('/api/')) {
    const ip = getIp(request)
    const { limited, remaining, resetAt } = isRateLimited(ip, pathname)

    if (limited) {
      return new NextResponse(
        JSON.stringify({ error: 'Too many requests. Please slow down.' }),
        {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': String(Math.ceil((resetAt - Date.now()) / 1000)),
            'X-RateLimit-Remaining': '0',
          },
        }
      )
    }

    const response = NextResponse.next()
    response.headers.set('X-RateLimit-Remaining', String(remaining))
    return response
  }

  return NextResponse.next()
}

export const config = {
  matcher: [
    /*
     * Match all paths except Next.js internals and static files
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:png|jpg|jpeg|gif|svg|ico|webp|woff2?|ttf|otf)).*)",
  ],
}
