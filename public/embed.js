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

  const emailInput = document.createElement("input");
  emailInput.className = "cf-comments-input";
  emailInput.type = "email";
  emailInput.placeholder = "Email (never published)";
  emailInput.maxLength = 254;
  emailInput.autocomplete = "email";
  emailInput.required = true;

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

  form.append(nameInput, emailInput, bodyInput, turnstileEl, submitBtn, note);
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
          author_email: emailInput.value,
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
