# Embeddable Comment System with Cloudflare Stack

An embeddable comment system can be constructed and deployed within a **single Cloudflare Worker** project by pairing **Workers Static Assets** (to host the client-side script) with **D1** (for serverless SQL storage) and **Turnstile** (for spam prevention). This architecture requires no external server, avoids legacy Workers Sites configuration—which was deprecated in Wrangler v4—and operates comfortably within Cloudflare's free tier for a typical blog.

## Architecture Overview

| Layer | Cloudflare Service | Responsibility | Free Tier Limits (as of December 2026) |
| :--- | :--- | :--- | :--- |
| **API & Script Hosting** | Workers + Static Assets | Serves `/api/*` endpoints and the static `/embed.js` widget from one deployment | Standard Workers Free allocation |
| **Database** | D1 (SQLite) | Stores comments, thread references, and moderation states | 5 million rows read/day; 100,000 rows written/day; 500 MB per database; 5 GB total across 10 databases |
| **Anti-Spam** | Turnstile | Runs invisible or interactive challenges and issues single-use tokens verified server-side | Included for standard widget deployments |
| **Throttling** | Rate Limiting Binding | Enforces approximate per-IP submission limits inside each Cloudflare location | Configurable per Worker via `ratelimits` |

> **Important Quota Notice:** As of September 1, 2026, Cloudflare strictly enforces D1 daily row-read and row-write limits on the Workers Free plan; queries fail until midnight UTC once exceeded. Indexing the comment lookup columns below prevents full table scans and keeps usage minimal.

## Implementation Guide

### 1. Initialize the Worker project and create the D1 database

*Prerequisite: Node.js and a Cloudflare account*

Scaffold a minimal JavaScript Worker project with C3 (`create-cloudflare-cli`):

```bash
npm create cloudflare@latest -- blog-comments
```

During the prompts, select **Hello World example**, **Worker only**, and **JavaScript**. Next, enter the project directory and provision a D1 database (optionally specifying a `--location` hint such as `apac` or `wnam` to place the primary database nearer to your readership):

```bash
cd blog-comments
npx wrangler d1 create blog-comments-db --location=apac
```

Record the `database_id` printed in the terminal output for the configuration file in the next step.

### 2. Configure bindings, static assets, and Turnstile secrets

In the Cloudflare dashboard, create a **Turnstile widget**, restrict its authorized hostnames to your blog domain (and `localhost` if testing locally, or maintain a separate widget for development), and copy both the **Site Key** and **Secret Key**.

Update `wrangler.jsonc` to bind the D1 database, expose `./public` via Workers Static Assets, and declare a rate-limiting binding (note that `period` must be either `10` or `60` seconds):

```jsonc
{
  "$schema": "./node_modules/wrangler/config-schema.json",
  "name": "blog-comments",
  "main": "src/index.js",
  "compatibility_date": "2026-12-23",
  "upload_source_maps": true,
  "assets": {
    "directory": "./public",
    "binding": "ASSETS"
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "blog-comments-db",
      "database_id": "REPLACE_WITH_YOUR_DATABASE_ID"
    }
  ],
  "ratelimits": [
    {
      "name": "COMMENT_LIMITER",
      "namespace_id": "1001",
      "simple": {
        "limit": 10,
        "period": 60
      }
    }
  ],
  "vars": {
    "ALLOWED_ORIGIN": "https://your-blog.example.com",
    "DEFAULT_STATUS": "pending"
  }
}
```

Never place sensitive keys inside `vars`. For local development, create a `.dev.vars` file (and ensure it is listed in `.gitignore`):

```ini
TURNSTILE_SECRET_KEY="YOUR_TURNSTILE_TEST_OR_SECRET_KEY"
ADMIN_TOKEN="generate-a-long-random-string"
```

For production, upload both secrets via Wrangler (each command deploys a new version immediately):

```bash
npx wrangler secret put TURNSTILE_SECRET_KEY
npx wrangler secret put ADMIN_TOKEN
```

### 3. Define and apply the D1 schema

Create `schema.sql` in the project root. The composite index on `(page_slug, status, created_at)` ensures that fetching approved comments for a single article reads only matching rows rather than scanning the entire table:

```sql
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  page_slug TEXT NOT NULL,
  parent_id INTEGER,
  author_name TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'spam')),
  created_at INTEGER NOT NULL,
  FOREIGN KEY (parent_id) REFERENCES comments(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_comments_slug_status_created
  ON comments (page_slug, status, created_at ASC);
```

Apply the schema to both your local development database and the remote production database:

```bash
npx wrangler d1 execute blog-comments-db --local --file=./schema.sql
npx wrangler d1 execute blog-comments-db --remote --file=./schema.sql
```

### 4. Implement the Worker API with Turnstile validation

Replace `src/index.js` with the following handler. It provides public read/submit endpoints, enforces strict CORS and parameterized SQL bindings, validates Turnstile tokens server-side against the Siteverify API (using a 5-second timeout as recommended), and includes bearer-authenticated moderation routes. Unmatched paths fall through to `env.ASSETS` so `/embed.js` is served automatically.

```javascript
const SITEVERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const encoder = new TextEncoder();

function corsHeaders(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = origin && origin === env.ALLOWED_ORIGIN ? origin : env.ALLOWED_ORIGIN;
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin",
  };
}

function jsonResponse(data, status, headers) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...headers,
    },
  });
}

async function verifyAdminToken(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const expected = env.ADMIN_TOKEN || "";
  if (!expected || !auth.startsWith("Bearer ")) return false;

  const provided = auth.slice(7);
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
  ]);
  const viewA = new Uint8Array(hashA);
  const viewB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < viewA.length; i += 1) diff |= viewA[i] ^ viewB[i];
  return diff === 0;
}

async function verifyTurnstile(token, ip, secretKey) {
  try {
    const res = await fetch(SITEVERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ secret: secretKey, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { success: false };
    return await res.json();
  } catch {
    return { success: false };
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === "OPTIONS" && url.pathname.startsWith("/api/")) {
      return new Response(null, { status: 204, headers: cors });
    }

    // Public: Fetch approved comments for a page
    if (url.pathname === "/api/comments" && request.method === "GET") {
      const slug = (url.searchParams.get("slug") || "").trim();
      if (!slug || slug.length > 200) {
        return jsonResponse({ error: "Invalid slug parameter." }, 400, cors);
      }

      const { results } = await env.DB.prepare(
        `SELECT id, parent_id, author_name, body, created_at
         FROM comments
         WHERE page_slug = ? AND status = 'approved'
         ORDER BY created_at ASC
         LIMIT 200`
      )
        .bind(slug)
        .all();

      return jsonResponse({ comments: results }, 200, cors);
    }

    // Public: Submit a new comment
    if (url.pathname === "/api/comments" && request.method === "POST") {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";

      if (env.COMMENT_LIMITER) {
        const { success } = await env.COMMENT_LIMITER.limit({ key: ip });
        if (!success) {
          return jsonResponse({ error: "Too many submissions. Please try again later." }, 429, cors);
        }
      }

      let payload;
      try {
        payload = await request.json();
      } catch {
        return jsonResponse({ error: "Malformed JSON body." }, 400, cors);
      }

      const slug = String(payload.page_slug || "").trim();
      const author = String(payload.author_name || "").trim();
      const body = String(payload.body || "").trim();
      const token = String(payload.turnstile_token || "").trim();
      const parentId = payload.parent_id ? Number(payload.parent_id) : null;

      if (!slug || slug.length > 200 || !author || author.length > 80 || !body || body.length > 2000) {
        return jsonResponse({ error: "One or more fields are missing or exceed length limits." }, 400, cors);
      }
      if (!token || token.length > 2048) {
        return jsonResponse({ error: "Verification token is missing or invalid." }, 400, cors);
      }
      if (parentId !== null && (!Number.isInteger(parentId) || parentId <= 0)) {
        return jsonResponse({ error: "Invalid parent comment identifier." }, 400, cors);
      }

      const check = await verifyTurnstile(token, ip, env.TURNSTILE_SECRET_KEY);
      if (!check.success) {
        return jsonResponse({ error: "Verification challenge failed." }, 403, cors);
      }

      const status = env.DEFAULT_STATUS === "approved" ? "approved" : "pending";
      const createdAt = Math.floor(Date.now() / 1000);

      const result = await env.DB.prepare(
        `INSERT INTO comments (page_slug, parent_id, author_name, body, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
        .bind(slug, parentId, author, body, status, createdAt)
        .run();

      return jsonResponse({ id: result.meta.last_row_id, status }, 201, cors);
    }

    // Protected: List comments by status for moderation
    if (url.pathname === "/api/admin/comments" && request.method === "GET") {
      if (!(await verifyAdminToken(request, env))) {
        return jsonResponse({ error: "Unauthorized." }, 401, cors);
      }
      const statusFilter = url.searchParams.get("status") || "pending";
      if (!["pending", "approved", "spam"].includes(statusFilter)) {
        return jsonResponse({ error: "Invalid status filter." }, 400, cors);
      }
      const { results } = await env.DB.prepare(
        `SELECT id, page_slug, parent_id, author_name, body, status, created_at
         FROM comments WHERE status = ? ORDER BY created_at DESC LIMIT 100`
      )
        .bind(statusFilter)
        .all();
      return jsonResponse({ comments: results }, 200, cors);
    }

    // Protected: Approve, flag, or delete a specific comment
    const adminMatch = url.pathname.match(/^\/api\/admin\/comments\/(\d+)$/);
    if (adminMatch && (request.method === "PATCH" || request.method === "DELETE")) {
      if (!(await verifyAdminToken(request, env))) {
        return jsonResponse({ error: "Unauthorized." }, 401, cors);
      }
      const id = Number(adminMatch[1]);

      if (request.method === "DELETE") {
        await env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
        return jsonResponse({ deleted: id }, 200, cors);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return jsonResponse({ error: "Malformed JSON body." }, 400, cors);
      }
      if (!["pending", "approved", "spam"].includes(body.status)) {
        return jsonResponse({ error: "Invalid status value." }, 400, cors);
      }

      await env.DB.prepare("UPDATE comments SET status = ? WHERE id = ?")
        .bind(body.status, id)
        .run();
      return jsonResponse({ id, status: body.status }, 200, cors);
    }

    // Fall back to static assets (serves /embed.js)
    return env.ASSETS.fetch(request);
  },
};
```

### 5. Build the embeddable client script

Create `public/embed.js`. Two deliberate design choices ensure security and compatibility:

1. **Standard Light DOM with prefixed classes** (`.cf-comments-*`) rather than Shadow DOM, because Cloudflare Turnstile widgets do not initialize reliably inside shadow roots.
2. **Explicit Turnstile rendering** (`?render=explicit`) and **text-only DOM insertion** (`textContent`) to avoid interfering with other forms on the blog and to prevent cross-site scripting (XSS).

```javascript
(() => {
  const mount = document.getElementById("blog-comments");
  if (!mount) return;

  const apiBase = (mount.dataset.api || "").replace(/\/$/, "");
  const sitekey = mount.dataset.sitekey || "";
  const slug = mount.dataset.slug || window.location.pathname;
  const theme = mount.dataset.theme || "auto";

  if (!apiBase || !sitekey) return;

  if (!document.getElementById("cf-comments-style")) {
    const style = document.createElement("style");
    style.id = "cf-comments-style";
    style.textContent = `
      .cf-comments { font-family: system-ui, sans-serif; max-width: 680px; margin: 2rem 0; }
      .cf-comments-item { border-bottom: 1px solid #d4d4d8; padding: 0.9rem 0; }
      .cf-comments-meta { font-size: 0.85rem; color: #52525b; margin-bottom: 0.35rem; }
      .cf-comments-body { white-space: pre-wrap; line-height: 1.5; margin: 0; }
      .cf-comments-form { display: grid; gap: 0.75rem; margin-top: 1.5rem; }
      .cf-comments-input { width: 100%; padding: 0.6rem; border: 1px solid #a1a1aa; border-radius: 4px; box-sizing: border-box; }
      .cf-comments-btn { width: fit-content; padding: 0.6rem 1.2rem; border: none; border-radius: 4px; background: #18181b; color: #fff; cursor: pointer; }
      .cf-comments-btn:disabled { opacity: 0.6; cursor: not-allowed; }
      .cf-comments-note { font-size: 0.9rem; margin: 0; }
    `;
    document.head.appendChild(style);
  }

  const root = document.createElement("section");
  root.className = "cf-comments";
  const list = document.createElement("div");
  const form = document.createElement("form");
  form.className = "cf-comments-form";

  const nameInput = document.createElement("input");
  nameInput.className = "cf-comments-input";
  nameInput.placeholder = "Your name";
  nameInput.maxLength = 80;
  nameInput.required = true;

  const bodyInput = document.createElement("textarea");
  bodyInput.className = "cf-comments-input";
  bodyInput.placeholder = "Write a comment...";
  bodyInput.rows = 4;
  bodyInput.maxLength = 2000;
  bodyInput.required = true;

  const turnstileEl = document.createElement("div");
  const submitBtn = document.createElement("button");
  submitBtn.className = "cf-comments-btn";
  submitBtn.type = "submit";
  submitBtn.textContent = "Post Comment";

  const note = document.createElement("p");
  note.className = "cf-comments-note";

  form.append(nameInput, bodyInput, turnstileEl, submitBtn, note);
  root.append(list, form);
  mount.replaceChildren(root);

  let token = "";
  let widgetId = null;

  function loadTurnstile() {
    return new Promise((resolve) => {
      if (window.turnstile) return resolve();
      const script = document.createElement("script");
      script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.async = true;
      script.onload = resolve;
      document.head.appendChild(script);
    });
  }

  async function fetchComments() {
    const res = await fetch(`${apiBase}/api/comments?slug=${encodeURIComponent(slug)}`);
    if (!res.ok) {
      list.textContent = "Unable to load comments at this time.";
      return;
    }
    const { comments } = await res.json();
    list.replaceChildren();

    if (!comments.length) {
      const empty = document.createElement("p");
      empty.className = "cf-comments-note";
      empty.textContent = "No comments have been published yet.";
      list.appendChild(empty);
      return;
    }

    for (const item of comments) {
      const article = document.createElement("article");
      article.className = "cf-comments-item";

      const meta = document.createElement("div");
      meta.className = "cf-comments-meta";
      const date = new Date(item.created_at * 1000).toLocaleDateString();
      meta.textContent = `${item.author_name} · ${date}`;

      const text = document.createElement("p");
      text.className = "cf-comments-body";
      text.textContent = item.body;

      article.append(meta, text);
      list.appendChild(article);
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!token) {
      note.textContent = "Please complete the verification check before submitting.";
      return;
    }

    submitBtn.disabled = true;
    note.textContent = "Submitting...";

    try {
      const res = await fetch(`${apiBase}/api/comments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          page_slug: slug,
          author_name: nameInput.value,
          body: bodyInput.value,
          turnstile_token: token,
        }),
      });
      const data = await res.json();

      if (!res.ok) {
        note.textContent = data.error || "Submission failed.";
      } else {
        form.reset();
        note.textContent =
          data.status === "approved"
            ? "Your comment has been published."
            : "Your comment has been submitted and is awaiting moderation.";
        if (data.status === "approved") await fetchComments();
      }
    } catch {
      note.textContent = "A network error occurred while submitting your comment.";
    } finally {
      token = "";
      if (window.turnstile && widgetId !== null) window.turnstile.reset(widgetId);
      submitBtn.disabled = false;
    }
  });

  fetchComments();
  loadTurnstile().then(() => {
    widgetId = window.turnstile.render(turnstileEl, {
      sitekey,
      theme,
      callback: (value) => { token = value; },
      "expired-callback": () => { token = ""; },
      "error-callback": () => { token = ""; },
    });
  });
})();
```

### 6. Deploy the Worker and embed the widget in your blog

Test locally with `npx wrangler dev`, which uses an isolated local D1 database via Miniflare. Once verified, deploy to Cloudflare:

```bash
npx wrangler deploy
```

Paste the following snippet into your blog post template where comments should appear. Replace `YOUR_SUBDOMAIN`, `YOUR_TURNSTILE_SITE_KEY`, and `data-slug` (omit `data-slug` to default to `window.location.pathname`):

```html
<div
  id="blog-comments"
  data-api="https://blog-comments.YOUR_SUBDOMAIN.workers.dev"
  data-sitekey="YOUR_TURNSTILE_SITE_KEY"
  data-slug="/posts/my-article"
  data-theme="auto"
></div>
<script
  src="https://blog-comments.YOUR_SUBDOMAIN.workers.dev/embed.js"
  defer
></script>
```

## Moderation and Operational Notes

* **Approving pending comments:** Because `DEFAULT_STATUS` is set to `"pending"` by default, new comments remain hidden until approved. You may list and approve comments directly with `curl`:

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

* **Turnstile token lifecycle:** Tokens expire after 300 seconds (5 minutes) and are single-use; calling `window.turnstile.reset(widgetId)` after every submission ensures subsequent comments receive a fresh challenge.
* **Rate limiting behavior:** Workers Rate Limiting counts are eventually consistent and evaluated per Cloudflare edge location, so rapid bursts across multiple regions may temporarily exceed the configured threshold. Pairing it with Turnstile and `pending` moderation provides reliable protection.
* **Custom domains and multiple blogs:** To avoid third-party cookie or tracking concerns and keep the script URL under your own brand, bind a custom route (such as `comments.your-blog.example.com`) in the Cloudflare dashboard or `wrangler.jsonc`. If embedding across multiple domains, replace the single `ALLOWED_ORIGIN` check with an allowlist parsed from an environment variable.

## Styling Options for the Comment System

Not strictly API-only. The guide combines **both** a **JSON API** (`/api/*`) and a **prebuilt client script** (`/embed.js`) served from the same Worker via Workers Static Assets. However, because `embed.js` renders plain HTML elements directly into the standard page DOM (rather than inside an isolated Shadow DOM), you retain full control over styling.

### Three Ways to Handle Styling

| Approach | What the Worker Serves | Where Styling Lives | Best For | 
| :--- | :--- | :--- | :--- | 
| **1. Default `embed.js`** (as provided) | API + HTML rendering + baseline CSS injected into `<head>` | In `embed.js`, with optional overrides in your blog CSS | Fastest drop-in setup that looks functional immediately | 
| **2. Unstyled `embed.js`** | API + HTML rendering + submission/Turnstile logic only | 100% in your blog's stylesheet (remove the `<style id="cf-comments-style">` block from `public/embed.js`) | Keeping comment markup/logic centralized while matching your blog's exact CSS | 
| **3. True API-Only (Headless)** | JSON API only (delete `public/embed.js` and remove the `assets` block in `wrangler.jsonc`) | 100% in your blog's templates, JavaScript, and CSS | Full control over HTML markup, layout, animations, and client-side frameworks | 

### Two Important Details If You Keep `embed.js`

* **CSS specificity when overriding defaults:** Because `embed.js` dynamically appends `<style id="cf-comments-style">` to `document.head` after your blog's static stylesheets have loaded, selectors with equal specificity will lose to the injected defaults. Target the mount container to override cleanly (targeting any of the `.cf-comments-*` classes—`.cf-comments`, `.cf-comments-item`, `.cf-comments-meta`, `.cf-comments-body`, `.cf-comments-form`, `.cf-comments-input`, `.cf-comments-btn`, and `.cf-comments-note`):

  ```css
  #blog-comments .cf-comments {
    max-width: 100%;
    font-family: inherit;
  }

  #blog-comments .cf-comments-btn {
    background: #111111;
    border-radius: 0;
  }
  ```

  Alternatively, deleting the `if (!document.getElementById("cf-comments-style"))` block inside `public/embed.js` prevents default styles from being injected at all, allowing your blog's CSS to style the classes without specificity conflicts.

* **Cloudflare Turnstile styling exception:** Because the Turnstile widget renders inside a cross-origin iframe, your blog's CSS cannot modify its internal appearance. You can only align its appearance using the widget configuration attributes—primarily `data-theme` (`"auto"`, `"light"`, or `"dark"`), which the snippet already exposes.

## Deployment Alternatives (No Local CLI Required)

No, the system is not restricted to local CLI deployment. Although the **Wrangler CLI** provides the most direct way to deploy the exact configuration in the guide, you can deploy the project using **Git integration** with no local CLI installed, or deploy a **slightly simplified version** entirely within the Cloudflare dashboard.

### Comparison of Deployment Methods

| Deployment Method | Local CLI Required? | Supports Exact Guide As-Is? | Key Notes |
| :--- | :--- | :--- | :--- |
| **Wrangler CLI** | Yes | Yes | Enables local testing (`wrangler dev`) and direct D1 CLI migrations. |
| **Workers Builds (Git Integration)** | No | Yes | Connects a GitHub, GitLab, Artifacts, or Cursor Origin repository; Cloudflare executes Wrangler automatically on push. |
| **Cloudflare Dashboard Only** | No | No (2 adjustments required) | Uses the browser editor (`Edit code`), D1 Console, and Settings; omits Workers Static Assets upload and the `ratelimits` binding. |
| **External CI/CD or REST API** | No (local) | Yes | Suitable for unsupported Git providers (such as Bitbucket or self-hosted Git) using Wrangler inside CI runners, or programmatic API uploads. |

### Option 1: Git Integration (No Local CLI, Full Feature Support)

If you prefer not to install Node.js or Wrangler locally, **Workers Builds** can run the deployment inside Cloudflare's build environment while preserving every component of the original guide.

1. **Create and initialize D1 in the dashboard:** Navigate to **D1 SQL database**, select **Create Database**, and record the resulting `database_id`. Open the database, select **Console**, paste the contents of `schema.sql`, and click **Execute**.
2. **Place the project files in a repository:** Commit `wrangler.jsonc` (with your `database_id`), `src/index.js`, and `public/embed.js` to GitHub or GitLab (self-hosted instances are not supported by Workers Builds).
3. **Connect the repository:** Navigate to **Workers & Pages**, select **Create application**, choose your Git provider and repository, and select **Save and Deploy**. Subsequent pushes trigger deployments automatically.
4. **Configure runtime secrets:** Create your Turnstile widget in the Cloudflare dashboard, then open your Worker and add `TURNSTILE_SECRET_KEY` and `ADMIN_TOKEN` under **Settings → Variables and Secrets**. Be sure to place these under **runtime** variables and secrets—not **Build variables and secrets**, which are only exposed inside the CI container during builds and cannot be read by your Worker at runtime.

### Option 2: Cloudflare Dashboard Only (No CLI, No Git)

A pure browser-based deployment is feasible, though two dashboard limitations require minor adjustments to the guide:

* **Remove the `ratelimits` binding:** Rate limiting bindings are not currently visible or configurable in the Cloudflare dashboard. Remove the `env.COMMENT_LIMITER` block from `src/index.js` and rely on Turnstile plus `"pending"` moderation. If your blog domain is proxied through Cloudflare, you may instead create a WAF rule under **Security rules → Create rule → Rate limiting rules**.
* **Do not use "Upload static files" on an API Worker:** In the Workers dashboard, uploading a ZIP via **Upload static files** creates an assets-only version—replacing your script and clearing existing bindings and secrets. To avoid this, either:
  1. **Host `embed.js` directly on your blog** and deploy only the JSON API code in the Worker, or
  2. **Embed the script text inside `src/index.js`** and return it on `GET /embed.js` with `Content-Type: application/javascript; charset=utf-8` (note that requests served by the Worker script count against the 100,000/day free Worker quota, unlike Workers Static Assets).

With those two adjustments applied, you can complete the entire setup in the browser:

1. Create the D1 database and execute `schema.sql` through the D1 **Console** tab.
2. Create a Worker, open **Edit code**, paste the adapted `src/index.js`, and deploy.
3. Under **Settings → Bindings**, bind your D1 database to the variable name `DB`.
4. Under **Settings → Variables and secrets**, add `ALLOWED_ORIGIN`, `DEFAULT_STATUS`, `TURNSTILE_SECRET_KEY`, and `ADMIN_TOKEN`.

*(Note: Deploying via the dashboard omits local simulation through `wrangler dev`, so you will test directly against the live Workers URL.)*