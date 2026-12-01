// track.js - one visit beacon to the portfolio API, plus Cloudflare Web Analytics.
// Loaded by every page. Fire and forget: a dead backend changes nothing on the page.
// Skipped when the browser sends Do Not Track or Global Privacy Control.

// PLACEHOLDER: the URL `npx wrangler deploy` prints. Unset means no beacon and no form.
const PROD_API = "https://portfolio-api.<SUBDOMAIN>.workers.dev";
const LOCAL = location.hostname === "localhost" || location.hostname === "127.0.0.1";
export const API = LOCAL ? "http://localhost:8787" : PROD_API;
export const API_READY = !API.includes("<");

// PLACEHOLDER: the Web Analytics token from the Cloudflare dashboard. Empty means off.
const CF_BEACON_TOKEN = "";

const optedOut = navigator.doNotTrack === "1" || navigator.globalPrivacyControl === true;

// Random per-tab id in sessionStorage. Gone when the tab closes. Not a cookie.
function sessionId() {
  try {
    let id = sessionStorage.getItem("sid");
    if (!id) sessionStorage.setItem("sid", (id = crypto.randomUUID()));
    return id;
  } catch {
    return crypto.randomUUID();
  }
}

if (!optedOut && API_READY) {
  try {
    // A string body is sent as text/plain, so the browser needs no preflight.
    navigator.sendBeacon(
      API + "/v1/hit",
      JSON.stringify({ p: location.pathname, r: document.referrer, s: sessionId() }),
    );
  } catch {
    // Beacon unsupported or blocked. Nothing to do.
  }
}

if (!optedOut && CF_BEACON_TOKEN) {
  const s = document.createElement("script");
  s.defer = true;
  s.src = "https://static.cloudflareinsights.com/beacon.min.js";
  s.dataset.cfBeacon = JSON.stringify({ token: CF_BEACON_TOKEN });
  document.body.append(s);
}
