import { requireAdmin } from "./session.js";

const respond = (body, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const query = `query ($accountId: string!, $start: Date!, $end: Date!) {
  viewer {
    accounts(filter: {accountTag: $accountId}) {
      durableObjectsInvocationsAdaptiveGroups(
        filter: {date_geq: $start, date_leq: $end}
        limit: 1
      ) {
        sum { requests }
      }
    }
  }
}`;

const dateString = (date) => date.toISOString().slice(0, 10);

const billingCycleDate = (year, month, day) => {
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, lastDay)));
};

export async function onRequestPost({ request, env }) {
  const payload = await request.json().catch(() => null);
  const admin = requireAdmin(payload, env);
  if (!admin.ok) return admin.response;

  const { CF_ANALYTICS_ACCOUNT_ID: accountId, CF_ANALYTICS_API_TOKEN: token } = env;
  if (!/^[a-f0-9]{32}$/i.test(accountId ?? "") || !token) {
    return respond({ ok: false, error: "DO_USAGE_NOT_CONFIGURED" }, 503);
  }

  const now = new Date();
  const today = dateString(now);
  const plan = env.CF_DO_REQUEST_PLAN;
  let start = today;
  let allowance = plan === "free" ? 100000 : null;
  const billingDay = Number(env.CF_DO_BILLING_START_DAY);
  if (plan === "paid" && Number.isInteger(billingDay) && billingDay >= 1 && billingDay <= 31) {
    const year = now.getUTCFullYear();
    const month = now.getUTCMonth();
    const currentStart = billingCycleDate(year, month, billingDay);
    start = dateString(now >= currentStart ? currentStart : billingCycleDate(year, month - 1, billingDay));
    allowance = 1000000;
  }

  try {
    const response = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables: { accountId, start, end: today } }),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error("Cloudflare Analytics request failed");

    const result = await response.json();
    const groups = result.data?.viewer?.accounts?.[0]?.durableObjectsInvocationsAdaptiveGroups;
    if (result.errors?.length || !Array.isArray(groups)) throw new Error("Cloudflare Analytics unavailable");

    const requests = groups.length === 0 ? 0 : groups[0]?.sum?.requests;
    if (!Number.isFinite(requests) || requests < 0) throw new Error("Invalid request count");

    return respond({
      requests,
      allowance,
      remaining: allowance === null ? null : Math.max(0, allowance - requests),
      start,
      end: today,
      plan: plan === "free" || plan === "paid" ? plan : null,
    });
  } catch {
    return respond({ ok: false, error: "DO_USAGE_UNAVAILABLE" }, 502);
  }
}
