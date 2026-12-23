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

    // Throttle admin endpoints to slow down token brute-forcing
    if (url.pathname.startsWith("/api/admin/")) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (env.ADMIN_LIMITER) {
        const { success } = await env.ADMIN_LIMITER.limit({ key: ip });
        if (!success) {
          return jsonResponse({ error: "Too many requests. Please try again later." }, 429, cors);
        }
      }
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
      const email = String(payload.author_email || "").trim();
      const body = String(payload.body || "").trim();
      const token = String(payload.turnstile_token || "").trim();
      const parentId = payload.parent_id ? Number(payload.parent_id) : null;

      if (!slug || slug.length > 200 || !author || author.length > 80 || !body || body.length > 2000) {
        return jsonResponse({ error: "One or more fields are missing or exceed length limits." }, 400, cors);
      }
      if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return jsonResponse({ error: "A valid email address is required." }, 400, cors);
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
        `INSERT INTO comments (page_slug, parent_id, author_name, author_email, body, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(slug, parentId, author, email || null, body, status, createdAt)
        .run();

      return jsonResponse({ id: result.meta.last_row_id, status }, 201, cors);
    }

    // Protected: List comments by status (paginated + searchable)
    if (url.pathname === "/api/admin/comments" && request.method === "GET") {
      if (!(await verifyAdminToken(request, env))) {
        return jsonResponse({ error: "Unauthorized." }, 401, cors);
      }
      const statusFilter = url.searchParams.get("status") || "pending";
      if (!["pending", "approved", "spam"].includes(statusFilter)) {
        return jsonResponse({ error: "Invalid status filter." }, 400, cors);
      }

      const q = (url.searchParams.get("q") || "").trim().slice(0, 100);
      const cursor = Number(url.searchParams.get("cursor") || 0);
      const limitRaw = Number(url.searchParams.get("limit") || 50);
      const limit = Number.isInteger(limitRaw) ? Math.min(Math.max(limitRaw, 1), 100) : 50;

      let sql = `SELECT id, page_slug, parent_id, author_name, author_email, body, status, created_at
                 FROM comments WHERE status = ?`;
      const params = [statusFilter];

      if (q) {
        const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
        sql += ` AND (author_name LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\' OR page_slug LIKE ? ESCAPE '\\')`;
        params.push(like, like, like);
      }
      if (Number.isInteger(cursor) && cursor > 0) {
        sql += " AND id < ?";
        params.push(cursor);
      }
      sql += " ORDER BY id DESC LIMIT ?";
      params.push(limit);

      const { results } = await env.DB.prepare(sql).bind(...params).all();
      const nextCursor = results.length === limit ? results[results.length - 1].id : null;

      return jsonResponse({ comments: results, next_cursor: nextCursor }, 200, cors);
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
