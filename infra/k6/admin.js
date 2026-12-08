/**
 * Office pages for a 5,000-guard company (SPEC §3: admin pages < 1 s; docs/LOAD_TEST.md, D-113).
 *
 * Several office people click through the busiest pages at once. Each request is one page's data
 * call, exactly as the admin website makes it; the target is checked on p95 per page.
 *
 *   pnpm db:seed --guards 5000 --sites 750
 *   k6 run infra/k6/admin.js                       # 10 office users for 3 minutes
 *   k6 run -e USERS=30 -e DURATION=5m infra/k6/admin.js
 *
 * Settings (-e NAME=value): API_URL, USERS, DURATION, OWNER_EMAIL, OWNER_PASSWORD, MFA_SECRET, ORIGIN.
 */
import { check, fail, sleep } from "k6";
import http from "k6/http";
import { API } from "./lib/guard.js";
import { ORIGIN, ownerEmail, ownerPassword, signIn, useSession } from "./lib/office.js";

const USERS = Number(__ENV.USERS || 10);

const day = (offset = 0) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const lastMonth = () => {
  const d = new Date();
  const m = d.getUTCMonth(); // 0-based: already last month 1-based
  return m === 0
    ? `${d.getUTCFullYear() - 1}-12`
    : `${d.getUTCFullYear()}-${String(m).padStart(2, "0")}`;
};

/** name → path; the names are the admin pages. */
function pages(siteId) {
  const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
  const to = new Date().toISOString();
  return {
    me: "/v1/auth/me",
    home_numbers: "/v1/live/summary",
    today: `/v1/today?day=${day()}&page=1`,
    live_map: "/v1/live/snapshot",
    staff: "/v1/staff?limit=50&offset=0&status=active",
    staff_search: "/v1/staff?limit=50&offset=0&status=active&q=kan",
    sites: "/v1/sites",
    schedule_week: `/v1/schedule/week?siteId=${siteId}&start=${day(-new Date().getUTCDay() + 1)}`,
    alerts: "/v1/alerts?status=active&limit=100",
    patrols: `/v1/patrols/summary?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    reports: `/v1/reports/attendance?from=${day(-7)}&to=${day()}&groupBy=site`,
    pay: `/v1/pay/periods/${lastMonth()}?show=all`,
    pay_preview: `/v1/pay/periods/${lastMonth()}/preview`,
    review_queue: "/v1/review-queue?limit=50",
    billing: "/v1/billing",
    audit: "/v1/audit?limit=50",
  };
}

const NAMES = Object.keys(pages("x"));

export const options = {
  scenarios: {
    office: { executor: "constant-vus", vus: USERS, duration: __ENV.DURATION || "3m" },
  },
  thresholds: Object.fromEntries([
    ...NAMES.map((n) => [`http_req_duration{name:${n}}`, ["p(95)<1000"]]),
    ["http_req_failed{kind:page}", ["rate<0.01"]],
    ["http_reqs{kind:page}", ["count>0"]],
  ]),
  summaryTrendStats: ["avg", "med", "p(95)", "p(99)", "max"],
};

export function setup() {
  // One sign-in for everyone: an authenticator code works once (replay protection).
  const cookies = signIn(ownerEmail(), ownerPassword());
  useSession(cookies);
  const sites = http.get(`${API}/v1/sites`, { headers: { origin: ORIGIN } }).json();
  const list = Array.isArray(sites) ? sites : sites.items || [];
  if (!list.length) fail("no sites: seed the demo company first");
  return { cookies, sites: list.map((s) => s.id) };
}

export default function (data) {
  useSession(data.cookies);
  const site = data.sites[Math.floor(Math.random() * data.sites.length)];
  const all = pages(site);
  for (const name of NAMES) {
    const r = http.get(`${API}${all[name]}`, {
      headers: { origin: ORIGIN, accept: "application/json" },
      tags: { name, kind: "page" },
    });
    check(r, { [`${name} ok`]: (x) => x.status === 200 });
    sleep(0.5 + Math.random()); // a person reads the page before the next click
  }
}
