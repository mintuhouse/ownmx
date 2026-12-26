// Authentication pages also work on API-only deployments without static assets.
export function accessPage(title: string, body: string, headers = new Headers()) {
  headers.set("Cache-Control", "no-store")
  headers.set("Content-Type", "text/html; charset=utf-8")
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  )
  headers.set("Referrer-Policy", "same-origin")
  headers.set("X-Content-Type-Options", "nosniff")
  headers.set("X-Frame-Options", "DENY")
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · OwnMX</title>
<style>body{font:16px/1.55 system-ui;color:#182338;max-width:28rem;margin:12vh auto;padding:1.5rem}
h1{font-size:1.6rem;letter-spacing:-.04em}p{color:#415674}button,a{display:inline-block;background:#215fe4;color:white;padding:.7rem 1rem;border-radius:.6rem;border:0;font:inherit;text-decoration:none;cursor:pointer}
textarea{display:block;margin:1rem 0;width:100%;font-size:1rem;box-sizing:border-box}</style>
<strong>OwnMX</strong><h1>${title}</h1>${body}</html>`,
    { headers },
  )
}
