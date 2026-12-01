// contact.js - progressive enhancement for the contact form on index.html.
// Without JavaScript, or with no backend configured, the form stays hidden and the
// LinkedIn fallback line stays visible.

import { API, API_READY } from "./track.js";

// PLACEHOLDER: the Turnstile site key (public). The test key always passes.
const TURNSTILE_SITEKEY = "1x00000000000000000000AA";

const form = document.querySelector("[data-contact]");
const fallback = document.querySelector("[data-contact-fallback]");
const status = document.querySelector("[data-contact-status]");
const slot = document.querySelector("[data-turnstile]");

let widget = null;
const shownAt = Date.now();

function say(text) {
  status.textContent = text;
}

function loadTurnstile() {
  if (document.querySelector("script[data-turnstile-api]")) return;
  window.onTurnstileLoad = () => {
    widget = window.turnstile.render(slot, { sitekey: TURNSTILE_SITEKEY, action: "contact" });
  };
  const s = document.createElement("script");
  s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=onTurnstileLoad";
  s.async = true;
  s.dataset.turnstileApi = "";
  s.onerror = () => say("The spam check did not load. Please message me on LinkedIn.");
  document.head.append(s);
}

const MESSAGES = {
  rate_limited: "Too many messages from your network. Wait a minute, or message me on LinkedIn.",
  invalid_fields: "Please check the fields and try again.",
  verification_failed: "The spam check failed. Please try again.",
};

async function submit(event) {
  event.preventDefault();
  const data = Object.fromEntries(new FormData(form));
  const token = window.turnstile && widget !== null ? window.turnstile.getResponse(widget) : "";
  if (!token) return say("Please complete the spam check first.");

  const button = form.querySelector("button[type=submit]");
  button.disabled = true;
  say("Sending...");
  try {
    const res = await fetch(API + "/v1/contact", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: data.name,
        email: data.email,
        subject: data.subject,
        message: data.message,
        website: data.website,
        t: Date.now() - shownAt,
        token,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (res.status === 201) {
      form.reset();
      say("Thanks. Your message arrived, and I will reply by email.");
    } else {
      const { error } = await res.json().catch(() => ({}));
      say(MESSAGES[error] || "The form is unavailable right now. Please message me on LinkedIn.");
    }
  } catch {
    say("The form is unavailable right now. Please message me on LinkedIn.");
  } finally {
    button.disabled = false;
    if (window.turnstile && widget !== null) window.turnstile.reset(widget);
  }
}

if (form && API_READY) {
  form.hidden = false;
  if (fallback) fallback.hidden = true;
  form.addEventListener("submit", submit);
  // Load Turnstile only when the form comes near the viewport.
  if ("IntersectionObserver" in window) {
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          io.disconnect();
          loadTurnstile();
        }
      },
      { rootMargin: "300px" },
    );
    io.observe(form);
  } else {
    loadTurnstile();
  }
}
