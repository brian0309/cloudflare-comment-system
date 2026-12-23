# Blog Comments (Cloudflare Worker + D1 + Turnstile)

Embeddable comment system built from `cloudflare_embeddable_comment_system_guide.md`.

## Files

| File | Purpose |
| :--- | :--- |
| `src/index.js` | Worker API (`/api/comments`, `/api/admin/comments`) with Turnstile + bearer-token moderation |
| `public/embed.js` | Drop-in widget rendered into `#blog-comments` |
| `public/admin.html` | Browser moderation UI at `/admin.html` (approve / spam / pending / delete) |
| `schema.sql` | D1 table + index |
| `wrangler.jsonc` | Bindings (D1, assets, rate limiter), vars |
| `.dev.vars.example` | Local secrets template (Turnstile test secret + admin token) |

## Setup

1. Install deps: `npm install`
2. Create the database and copy its ID into `wrangler.jsonc`:
   `npx wrangler d1 create blog-comments-db --location=apac`
3. Apply the schema:
   - local: `npm run db:local`
   - remote: `npm run db:remote`
4. Copy `.dev.vars.example` to `.dev.vars` and set your keys.
5. Run locally: `npm run dev` (default http://localhost:8787)
6. Deploy: `npm run deploy`

For production secrets:
```bash
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put ADMIN_TOKEN
```

## Embedding

```html
<div
  id="blog-comments"
  data-api="https://blog-comments.YOUR_SUBDOMAIN.workers.dev"
  data-sitekey="YOUR_TURNSTILE_SITE_KEY"
  data-slug="/posts/my-article"
  data-theme="auto"
></div>
<script src="https://blog-comments.YOUR_SUBDOMAIN.workers.dev/embed.js" defer></script>
```

## Moderation

### Browser UI

Open `https://blog-comments.YOUR_SUBDOMAIN.workers.dev/admin.html`, paste your
`ADMIN_TOKEN`, and click **Save**. The token is kept in `sessionStorage` only
(cleared when the tab closes) and is never stored server-side. The page itself
is public static HTML, but every action requires the token, and the API rejects
requests without a valid one.

### curl

```bash
# List pending comments
curl -H "Authorization: Bearer YOUR_ADMIN_TOKEN" \
  "https://blog-comments.YOUR_SUBDOMAIN.workers.dev/api/admin/comments?status=pending"

# Approve comment ID 1
curl -X PATCH -H "Authorization: Bearer YOUR_ADMIN_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"approved"}' \
  "https://blog-comments.YOUR_SUBDOMAIN.workers.dev/api/admin/comments/1"
```

## Local Turnstile testing

Use Cloudflare's test keys so the widget always passes:
- Site key: `1x00000000000000000000AA`
- Secret key: `1x0000000000000000000000000000000AA` (already in `.dev.vars.example`)

Don't forget to set `ALLOWED_ORIGIN` in `wrangler.jsonc` to your blog's origin.
