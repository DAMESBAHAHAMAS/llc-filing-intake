/**
 * The marketing report: every figure for the eight dashboard views, for one
 * period and the period of the same length before it.
 *
 * Pure: rows in, figures out (loadMarketingReport.ts reads the rows). Rules:
 *  - held, collected and refunded money are three separate figures; revenue is
 *    collected minus refunded, and a hold is never revenue;
 *  - a source that isn't connected gives null, never zero;
 *  - every rate comes with the two counts behind it;
 *  - test and own visits are left out before any row gets here;
 *  - cold, warm and unclassified are never added together inside a comparison.
 */
export type Destination = "cold" | "warm" | "unclassified";
export const DESTINATIONS: Destination[] = ["cold", "warm", "unclassified"];

export interface OrderRow {
  order_id: string;
  filing_session_id: string;
  customer_key: string;
  created_day: string;
  product: string;
  service_class: string;
  destination: Destination;
  utm_source: string | null;
  utm_campaign: string | null;
  landing_path: string | null;
  checkout_status: string;
  payment_status: string;
  total_cents: number;
  held_day: string | null;
  collected_day: string | null;
  collected_cents: number;
  stripe_received_cents: number | null;
  released_day: string | null;
  refunded_day: string | null;
  refunded_cents: number;
  failed_day: string | null;
  fulfillment_status: string;
  submitted_day: string | null;
  filed_day: string | null;
  completed_day: string | null;
  /** Hours from the card hold or payment to proof of filing. */
  hours_to_filed: number | null;
  /** Hours the order has been open since the hold or payment, when it isn't filed yet. */
  hours_open: number | null;
  intake_complete: boolean;
}

export interface LeadRow {
  form: "filing" | "scorecard";
  first_day: string;
  qualified_day: string | null;
  service_class: string;
  destination: Destination;
  utm_source: string | null;
  utm_campaign: string | null;
}

export interface EventCount {
  day: string;
  event_name: string;
  destination: Destination;
  service_class: string;
  utm_campaign: string | null;
  page_path: string | null;
  detail: string | null;
  events: number;
  /** Events from visitors who agreed to analytics. */
  identified: number;
}

/** One visitor who agreed to analytics, with the first time each stage was reached (ms). */
export interface VisitorRow {
  first_day: string;
  destination: Destination;
  service_class: string;
  utm_campaign: string | null;
  at: Array<number | null>;
}

export interface AdRow { day: string; dimension: string; campaign: string; name: string; impressions: number; clicks: number; cost_cents: number; conversions: number }
export interface SiteRow { day: string; page_path: string; destination_class: string; sessions: number; engaged_sessions: number; users: number; page_views: number; engagement_seconds: number }

export interface Period { from: string; to: string }
export interface Filters { destination?: Destination; service?: string; campaign?: string }

export interface ReportInput {
  period: Period;
  previous: Period;
  filters: Filters;
  orders: OrderRow[];
  leads: LeadRow[];
  events: EventCount[];
  visitors: VisitorRow[];
  /** null: the source has never been loaded. */
  ads: AdRow[] | null;
  site: SiteRow[] | null;
  experiments: unknown[];
}

export const STAGES = ["Awareness", "Interest", "Consideration", "Intent", "Purchase", "Onboarding and Retention"] as const;

export const inPeriod = (day: string | null, p: Period): boolean => day !== null && day >= p.from && day <= p.to;

/** A rate with the counts behind it. Null when there is nothing to divide by. */
export function rate(part: number | null, whole: number | null) {
  return part === null || whole === null ? null : { part, whole, value: whole > 0 ? part / whole : null };
}

const sum = <T>(rows: T[], pick: (r: T) => number): number => rows.reduce((n, r) => n + pick(r), 0);
const customers = (rows: OrderRow[]): number => new Set(rows.map((r) => r.customer_key)).size;

function average(values: Array<number | null>): number | null {
  const v = values.filter((x): x is number => x !== null);
  return v.length ? sum(v, (x) => x) / v.length : null;
}

export function moneyIn(orders: OrderRow[], p: Period) {
  const held = orders.filter((o) => inPeriod(o.held_day, p));
  const collected = orders.filter((o) => inPeriod(o.collected_day, p));
  const refunded = orders.filter((o) => inPeriod(o.refunded_day, p));
  const collectedCents = sum(collected, (o) => o.collected_cents);
  const refundedCents = sum(refunded, (o) => o.refunded_cents);
  return {
    held_cents: sum(held, (o) => o.total_cents),
    waiting_cents: sum(held.filter((o) => o.payment_status === "authorized"), (o) => o.total_cents),
    collected_cents: collectedCents,
    refunded_cents: refundedCents,
    revenue_cents: collectedCents - refundedCents,
    refunds: refunded.length,
  };
}

/** An order counts on the day its card hold was placed, or the day it was paid when there was no hold. */
const orderDay = (o: OrderRow): string | null => o.held_day ?? o.collected_day;

/** Collected money must equal what Stripe's signed notices say, order by order. */
export function matchToStripe(orders: OrderRow[], p: Period) {
  const collected = orders.filter((o) => inPeriod(o.collected_day, p));
  // collected_cents falls back to the order total when no notice exists, so a missing notice is a mismatch of its own.
  const wrong = collected.filter((o) => o.stripe_received_cents === null || o.stripe_received_cents !== o.total_cents);
  return {
    status: collected.length === 0 ? ("nothing_to_match" as const) : wrong.length ? ("mismatch" as const) : ("matched" as const),
    orders: collected.length,
    ours_cents: sum(collected, (o) => o.total_cents),
    stripe_cents: sum(collected, (o) => o.stripe_received_cents ?? 0),
    order_ids: wrong.map((o) => o.order_id),
  };
}

function totals(i: ReportInput, p: Period) {
  const placed = i.orders.filter((o) => inPeriod(orderDay(o), p));
  const collected = i.orders.filter((o) => inPeriod(o.collected_day, p));
  const leads = i.leads.filter((l) => inPeriod(l.first_day, p));
  const qualified = i.leads.filter((l) => inPeriod(l.qualified_day, p)).length;
  const count = (name: string) => sum(i.events.filter((e) => e.event_name === name && inPeriod(e.day, p)), (e) => e.events);
  const money = moneyIn(i.orders, p);
  const paid = customers(collected);

  const ads = i.ads?.filter((a) => a.dimension === "campaign" && inPeriod(a.day, p)) ?? null;
  const spend = ads && sum(ads, (a) => a.cost_cents);
  const clicks = ads && sum(ads, (a) => a.clicks);
  const impressions = ads && sum(ads, (a) => a.impressions);
  // Only people who came from an ad belong under an ad's cost.
  const adCampaigns = new Set(ads?.map((a) => a.campaign.toLowerCase()));
  const fromAds = <T extends { utm_campaign: string | null }>(rows: T[]) => rows.filter((r) => r.utm_campaign !== null && adCampaigns.has(r.utm_campaign));
  const adLeads = ads && fromAds(leads).length;
  const adQualified = ads && fromAds(i.leads.filter((l) => inPeriod(l.qualified_day, p))).length;
  const adPaid = ads && customers(fromAds(collected));

  const wanted = i.filters.destination ?? "all";
  const site = i.site?.filter((s) => s.page_path === "" && s.destination_class === wanted && inPeriod(s.day, p)) ?? null;
  const sessions = site && sum(site, (s) => s.sessions);
  const engaged = site && sum(site, (s) => s.engaged_sessions);

  return {
    spend_cents: spend, impressions, clicks,
    click_through: rate(clicks, impressions),
    cost_per_click_cents: spend !== null && clicks ? spend / clicks : null,
    sessions, engagement: rate(engaged, sessions), bounce: rate(sessions !== null && engaged !== null ? sessions - engaged : null, sessions),
    landing_views: count("landing_page_view"),
    leads: leads.length, qualified_leads: qualified,
    orders: placed.length, paid_customers: paid,
    ...money,
    average_order_cents: collected.length ? money.collected_cents / collected.length : null,
    cost_per_lead_cents: spend !== null && adLeads ? spend / adLeads : null,
    cost_per_qualified_lead_cents: spend !== null && adQualified ? spend / adQualified : null,
    acquisition_cost_cents: spend !== null && adPaid ? spend / adPaid : null,
    overall_conversion: rate(paid, sessions),
  };
}

/** Only the rows a set of filters covers. Ad rows carry no label of their own, so a campaign follows the label of the visits it sent. */
function scope(input: ReportInput, filters: Filters): ReportInput {
  const { destination, service, campaign } = filters;
  const keep = <T extends { destination: Destination; service_class: string; utm_campaign: string | null }>(rows: T[]) =>
    rows.filter((r) => (!destination || r.destination === destination) && (!service || r.service_class === service) && (campaign === undefined || (r.utm_campaign ?? "") === campaign));
  const orders = keep(input.orders), leads = keep(input.leads), events = keep(input.events), visitors = keep(input.visitors);
  const seen = new Set([...orders, ...leads, ...events].map((r) => r.utm_campaign));
  const ads = input.ads?.filter((a) => (campaign === undefined || a.campaign.toLowerCase() === campaign) && ((!destination && !service) || seen.has(a.campaign.toLowerCase()))) ?? null;
  // Google's site figures can't be split by campaign or service here, so a narrower view shows none rather than the wrong ones.
  const site = campaign !== undefined || service ? null : input.site;
  return { ...input, filters, orders, leads, events, visitors, ads, site };
}

const compare = <K extends string>(input: ReportInput, base: Filters, keys: K[], as: (key: K) => Filters) =>
  keys.map((key) => ({ key, ...totals(scope(input, { ...base, ...as(key) }), input.period) }));

/** Furthest stage reached, counted once per visitor who agreed to analytics. */
export function funnel(visitors: VisitorRow[], p: Period) {
  const cohort = visitors.filter((v) => inPeriod(v.first_day, p));
  const furthest = cohort.map((v) => v.at.reduce<number>((last, t, n) => (t !== null ? n : last), 0));
  return STAGES.map((stage, n) => {
    const entered = furthest.filter((f) => f >= n).length;
    const progressed = n + 1 < STAGES.length ? furthest.filter((f) => f > n).length : null;
    const hours = cohort.map((v) => {
      const here = v.at[n];
      const next = v.at.slice(n + 1).find((t) => t !== null) ?? null;
      return here !== null && next !== null && next >= here ? (next - here) / 3_600_000 : null;
    });
    return { stage, entered, progressed, conversion: rate(progressed, entered), average_hours: average(hours) };
  });
}

function dailyTrend(i: ReportInput) {
  const days: string[] = [];
  for (let d = Date.parse(`${i.period.from}T00:00:00Z`); d <= Date.parse(`${i.period.to}T00:00:00Z`); d += 86_400_000) days.push(new Date(d).toISOString().slice(0, 10));
  return days.map((day) => {
    const t = totals(i, { from: day, to: day });
    return { day, landing_views: t.landing_views, leads: t.leads, orders: t.orders, paid_customers: t.paid_customers, revenue_cents: t.revenue_cents, spend_cents: t.spend_cents, clicks: t.clicks, sessions: t.sessions };
  });
}

function pages(i: ReportInput) {
  const p = i.period;
  const events = i.events.filter((e) => inPeriod(e.day, p) && e.page_path);
  const site = i.site?.filter((s) => s.page_path !== "" && s.destination_class === (i.filters.destination ?? "all") && inPeriod(s.day, p));
  const paths = new Set([...events.map((e) => e.page_path as string), ...(site ?? []).map((s) => s.page_path)]);
  return [...paths].map((page_path) => {
    const here = events.filter((e) => e.page_path === page_path);
    const n = (...names: string[]) => sum(here.filter((e) => names.includes(e.event_name)), (e) => e.events);
    const g = site?.filter((s) => s.page_path === page_path);
    const sessions = g ? sum(g, (s) => s.sessions) : null;
    const engaged = g ? sum(g, (s) => s.engaged_sessions) : null;
    const landed = i.orders.filter((o) => o.landing_path === page_path);
    return {
      page_path,
      views: n("landing_page_view", "pricing_viewed", "service_details_viewed"),
      clicks: n("cta_clicked"), bookings: n("booking_opened"), name_searches: n("name_search_started"), filing_starts: n("filing_started"),
      // First page seen by the people behind these orders.
      orders: landed.filter((o) => inPeriod(orderDay(o), p)).length,
      sessions, page_views: g ? sum(g, (s) => s.page_views) : null,
      engagement: rate(engaged, sessions), bounce: rate(sessions !== null && engaged !== null ? sessions - engaged : null, sessions),
      average_seconds: g && sessions ? sum(g, (s) => s.engagement_seconds) / sessions : null,
    };
  }).sort((a, b) => b.views - a.views || (b.sessions ?? 0) - (a.sessions ?? 0) || a.page_path.localeCompare(b.page_path));
}

function steps(i: ReportInput) {
  const done = i.events.filter((e) => e.event_name === "filing_step_completed" && e.detail && inPeriod(e.day, i.period));
  const by = new Map<string, number>();
  for (const e of done) by.set(e.detail as string, (by.get(e.detail as string) ?? 0) + e.events);
  const number = (s: string) => Number(/^step-(\d+)/.exec(s)?.[1] ?? 999);
  return [...by].map(([step, completed]) => ({ step, completed })).sort((a, b) => number(a.step) - number(b.step));
}

function adTables(i: ReportInput) {
  if (!i.ads) return null;
  const rows = i.ads.filter((a) => inPeriod(a.day, i.period));
  return Object.fromEntries(
    ["campaign", "ad_group", "ad", "search_term", "country", "audience"].map((dimension) => {
      const by = new Map<string, AdRow>();
      for (const r of rows.filter((x) => x.dimension === dimension)) {
        const k = `${r.campaign}\n${r.name}`;
        const t = by.get(k);
        if (t) { t.impressions += r.impressions; t.clicks += r.clicks; t.cost_cents += r.cost_cents; t.conversions += r.conversions; }
        else by.set(k, { ...r });
      }
      return [dimension, [...by.values()].map((r) => ({
        campaign: r.campaign, name: r.name, impressions: r.impressions, clicks: r.clicks, cost_cents: r.cost_cents, conversions: r.conversions,
        click_through: rate(r.clicks, r.impressions),
        cost_per_click_cents: r.clicks ? r.cost_cents / r.clicks : null,
        cost_per_conversion_cents: r.conversions ? r.cost_cents / r.conversions : null,
        ...(dimension === "campaign" ? campaignResults(i, r.campaign) : {}),
      })).sort((a, b) => b.cost_cents - a.cost_cents)];
    }),
  );
}

function campaignResults(i: ReportInput, campaign: string) {
  const mine = <T extends { utm_campaign: string | null }>(rows: T[]) => rows.filter((r) => r.utm_campaign === campaign.toLowerCase());
  return {
    qualified_leads: mine(i.leads.filter((l) => inPeriod(l.qualified_day, i.period))).length,
    paid_customers: customers(mine(i.orders.filter((o) => inPeriod(o.collected_day, i.period)))),
  };
}

function pipeline(i: ReportInput) {
  const p = i.period;
  const made = i.orders.filter((o) => inPeriod(o.created_day, p));
  const collected = i.orders.filter((o) => inPeriod(o.collected_day, p));
  const products = [...new Set(collected.map((o) => o.product))].sort();
  return {
    inquiries: i.leads.filter((l) => inPeriod(l.first_day, p)).length,
    qualified: i.leads.filter((l) => inPeriod(l.qualified_day, p)).length,
    checkouts_opened: made.filter((o) => o.checkout_status === "checkout_created").length,
    checkouts_failed: made.filter((o) => o.checkout_status === "checkout_failed").length,
    // Left the payment page: opened, and still no hold, payment or failure on record.
    checkouts_abandoned: made.filter((o) => o.checkout_status === "checkout_created" && o.payment_status === "pending").length,
    payment_pending: i.orders.filter((o) => o.payment_status === "authorized").length,
    payments_failed: i.orders.filter((o) => inPeriod(o.failed_day, p)).length,
    holds_released: i.orders.filter((o) => inPeriod(o.released_day, p)).length,
    collected: collected.length,
    revenue_by_product: products.map((product) => ({ product, orders: collected.filter((o) => o.product === product).length, collected_cents: sum(collected.filter((o) => o.product === product), (o) => o.collected_cents) })),
  };
}

function fulfillment(i: ReportInput) {
  const started = i.orders.filter((o) => inPeriod(orderDay(o), i.period));
  const live = i.orders.filter((o) => o.payment_status === "authorized" || o.payment_status === "paid");
  const open = live.filter((o) => !o.filed_day);
  return {
    new_orders: started.length,
    intake_complete: rate(started.filter((o) => o.intake_complete).length, started.length),
    waiting_review: open.filter((o) => o.fulfillment_status === "requires_review").length,
    waiting_to_start: open.filter((o) => ["not_ready", "ready"].includes(o.fulfillment_status)).length,
    in_progress: open.filter((o) => ["in_progress", "transmitted"].includes(o.fulfillment_status)).length,
    failed: open.filter((o) => o.fulfillment_status === "failed").length,
    submitted: i.orders.filter((o) => inPeriod(o.submitted_day, i.period)).length,
    filed: i.orders.filter((o) => inPeriod(o.filed_day, i.period)).length,
    average_hours_to_filed: average(i.orders.filter((o) => inPeriod(o.filed_day, i.period)).map((o) => o.hours_to_filed)),
    oldest_open_hours: open.reduce<number | null>((m, o) => (o.hours_open !== null && (m === null || o.hours_open > m) ? o.hours_open : m), null),
    open_orders: open
      .map((o) => ({ order_id: o.order_id, product: o.product, payment_status: o.payment_status, fulfillment_status: o.fulfillment_status, hours_open: o.hours_open }))
      .sort((a, b) => (b.hours_open ?? 0) - (a.hours_open ?? 0)).slice(0, 25),
  };
}

/** What a daily check should see first. Counts only; nothing is judged against a target. */
function attention(i: ReportInput, sales: ReturnType<typeof pipeline>, work: ReturnType<typeof fulfillment>, match: ReturnType<typeof matchToStripe>) {
  const out: Array<{ level: "problem" | "check"; text: string }> = [];
  const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
  if (match.status === "mismatch") out.push({ level: "problem", text: `${n(match.order_ids.length, "paid order doesn't", "paid orders don't")} match Stripe's payment notices, so revenue is not shown.` });
  if (sales.checkouts_failed) out.push({ level: "problem", text: `${n(sales.checkouts_failed, "checkout", "checkouts")} could not open the payment page.` });
  if (sales.payments_failed) out.push({ level: "check", text: `${n(sales.payments_failed, "card payment was", "card payments were")} declined.` });
  if (work.failed) out.push({ level: "problem", text: `${n(work.failed, "order has", "orders have")} a failed fulfillment step.` });
  const placed = i.orders.filter((o) => inPeriod(orderDay(o), i.period));
  const noSource = placed.filter((o) => !o.utm_source && !o.landing_path).length;
  if (noSource) out.push({ level: "check", text: `${n(noSource, "order has", "orders have")} no recorded source.` });
  return out;
}

export function buildMarketingReport(input: ReportInput) {
  const i = scope(input, input.filters);
  const campaigns = [...new Set([...[...i.orders, ...i.leads, ...i.events].map((r) => r.utm_campaign ?? ""), ...(i.ads ?? []).map((a) => a.campaign.toLowerCase())])].sort();
  const match = matchToStripe(i.orders, i.period);
  const sales = pipeline(i);
  const work = fulfillment(i);
  const landing = i.events.filter((e) => e.event_name === "landing_page_view" && inPeriod(e.day, i.period));
  const eventTotal = (name: string) => sum(i.events.filter((e) => e.event_name === name && inPeriod(e.day, i.period)), (e) => e.events);
  return {
    current: totals(i, i.period),
    previous: totals(i, i.previous),
    trend: dailyTrend(i),
    by_destination: compare(input, i.filters, i.filters.destination ? [i.filters.destination] : DESTINATIONS, (destination) => ({ destination })),
    by_service: compare(input, i.filters, i.filters.service ? [i.filters.service] : ["llc", "series_llc"], (service) => ({ service })),
    // "" is every visit without a campaign tag.
    by_campaign: compare(input, i.filters, campaigns, (campaign) => ({ campaign })),
    ads: adTables(i),
    pages: pages(i),
    interview: { opened: eventTotal("filing_started"), steps: steps(i), finished: eventTotal("filing_completed") },
    name_search: { started: eventTotal("name_search_started"), completed: eventTotal("name_search_completed") },
    funnel: funnel(i.visitors, i.period),
    // How much of the traffic the funnel can speak for.
    funnel_coverage: rate(sum(landing, (e) => e.identified), sum(landing, (e) => e.events)),
    pipeline: sales,
    stripe_match: match,
    fulfillment: work,
    experiments: i.experiments,
    attention: attention(i, sales, work, match),
  };
}
export type MarketingReport = ReturnType<typeof buildMarketingReport>;
