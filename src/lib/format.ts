/** 12400 → "12.4K", 1200000 → "1.2M": how counts are shown everywhere. */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${trim(n / 1000)}K`;
  return `${trim(n / 1_000_000)}M`;
}
function trim(n: number) {
  return (n >= 100 ? Math.round(n) : Math.round(n * 10) / 10).toString();
}

/** "now", "5m", "3h", "Yesterday", "Mon", "4 Dec". */
export function ago(date: Date, now = new Date()): string {
  const s = Math.max(0, (now.getTime() - date.getTime()) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 2 * 86400) return "Yesterday";
  if (s < 7 * 86400) return date.toLocaleDateString("en-GB", { weekday: "short", timeZone: "Africa/Lagos" });
  return date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "Africa/Lagos" });
}

/** Which group a notification falls in. */
export function dayGroup(date: Date, now = new Date()): "Today" | "Yesterday" | "This week" | "Earlier" {
  const day = (d: Date) => d.toLocaleDateString("en-CA", { timeZone: "Africa/Lagos" });
  if (day(date) === day(now)) return "Today";
  if (day(date) === day(new Date(now.getTime() - 86400000))) return "Yesterday";
  if (now.getTime() - date.getTime() < 7 * 86400000) return "This week";
  return "Earlier";
}

export function clockTime(date: Date) {
  return date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "Africa/Lagos" });
}

/** A level from a running score, like Bigo's wealth and charm levels: 1, then slower and slower. */
export function level(score: number) {
  return Math.min(99, 1 + Math.floor(Math.sqrt(Math.max(0, score) / 50)));
}

/** "Sat 12 Dec · 6:00 PM" plus the pieces event cards use. */
export function eventWhen(date: Date) {
  const tz = "Africa/Lagos";
  const day = date.toLocaleDateString("en-GB", { weekday: "short", timeZone: tz });
  const dayNum = date.toLocaleDateString("en-GB", { day: "numeric", timeZone: tz });
  const month = date.toLocaleDateString("en-GB", { month: "short", timeZone: tz });
  const time = clockTime(date);
  return { when: `${day} ${dayNum} ${month} · ${time}`, day: day.toUpperCase(), date: dayNum };
}
