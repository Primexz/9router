export const HOUR_MS = 60 * 60 * 1000;
export const QUOTA_WINDOW_UNITS = [
  { value: "hours", label: "Hours", hours: 1 },
  { value: "days", label: "Days", hours: 24 },
  { value: "weeks", label: "Weeks", hours: 24 * 7 },
];

export function getQuotaWindowInterval(hours) {
  const unit = QUOTA_WINDOW_UNITS.findLast(item => hours % item.hours === 0);
  return { unit, amount: hours / unit.hours };
}

export function isQuotaTimestamp(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  return new Date(value).toJSON() === value;
}

export function getQuotaWindow(hours, anchor, now = new Date()) {
  const interval = hours * HOUR_MS;
  const origin = Date.parse(anchor);
  const start = origin + Math.floor(Math.max(0, now.getTime() - origin) / interval) * interval;
  return { startsAt: new Date(start).toISOString(), resetsAt: new Date(start + interval).toISOString() };
}
