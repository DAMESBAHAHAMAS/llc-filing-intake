import { Router } from "express";
import { pool } from "../db/pool.js";
import { describeError } from "../db/describeError.js";
import { MAX_EVENTS_PER_CALL, readEvent, saveEvents, type MarketingEvent } from "../marketing/events.js";

export const marketingEventsRouter = Router();

/**
 * POST /api/events  { events: [{ event_id, event_name, ... }] }
 *
 * Always answers 204 for a readable call, whether or not every event was kept:
 * the website must never show or retry anything because of tracking.
 */
marketingEventsRouter.post("/api/events", async (req, res) => {
  const list = (req.body as { events?: unknown } | undefined)?.events;
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_EVENTS_PER_CALL) {
    res.status(400).json({ error: `events must be a list of 1 to ${MAX_EVENTS_PER_CALL}` });
    return;
  }
  const now = new Date();
  const events = list.map((e) => readEvent(e, now)).filter((e): e is MarketingEvent => e !== null);
  try {
    await saveEvents(pool, events);
  } catch (err) {
    console.error("[marketing events] not saved:", describeError(err));
  }
  res.status(204).end();
});
