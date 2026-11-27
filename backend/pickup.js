import fs from 'node:fs/promises';
import path from 'node:path';

// Pickup times are checked against data/business.json opening hours.
// Times use the server's local clock as the shop's time zone.

const BUSINESS_PATH = path.join(process.cwd(), 'data', 'business.json');
const MAX_DAYS_AHEAD = 14;
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const PICKUP_TIME_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

export async function readBusiness() {
  return JSON.parse(await fs.readFile(BUSINESS_PATH, 'utf8'));
}

// "9:00 AM" -> 540 minutes after midnight.
function toMinutes(clockTime) {
  const match = /^(\d{1,2}):(\d{2})\s*(AM|PM)$/i.exec(clockTime.trim());
  if (!match) throw new Error(`Unreadable time in business.json: ${clockTime}`);
  const [, hours, minutes, period] = match;
  return ((Number(hours) % 12) + (period.toUpperCase() === 'PM' ? 12 : 0)) * 60 + Number(minutes);
}

// "Monday to Friday" -> [1..5]; "Saturday" -> [6].
function toDayNumbers(days) {
  const [first, last = first] = days.split(/\s+to\s+/i).map((day) => DAY_NAMES.indexOf(day.trim()));
  if (first === -1 || last === -1) throw new Error(`Unreadable days in business.json: ${days}`);
  const numbers = [];
  for (let day = first; ; day = (day + 1) % 7) {
    numbers.push(day);
    if (day === last) return numbers;
  }
}

// Opening hours for a weekday, as { open, close } in minutes, or null when closed.
function hoursForDay(business, dayNumber) {
  const entry = business.hours.find((row) => toDayNumbers(row.days).includes(dayNumber));
  if (!entry || !entry.open || !entry.close) return null;
  return { open: toMinutes(entry.open), close: toMinutes(entry.close) };
}

// Formats a Date as 'YYYY-MM-DDTHH:MM' plus its weekday, in local time.
export function describeLocalTime(date) {
  const pad = (value) => String(value).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return { stamp, weekday: DAY_NAMES[date.getDay()] };
}

// Returns an error message, or null when the pickup time is valid.
export function checkPickupTime(pickupTime, business, now = new Date()) {
  const match = PICKUP_TIME_PATTERN.exec(pickupTime);
  if (!match) {
    return 'Pickup time must look like 2026-11-28T14:30 (date and 24-hour time).';
  }
  const [, year, month, day, hours, minutes] = match.map(Number);
  const time = new Date(year, month - 1, day, hours, minutes);
  if (time.getMonth() !== month - 1 || time.getDate() !== day || hours > 23 || minutes > 59) {
    return 'That date or time does not exist.';
  }
  if (time <= now) {
    return 'That pickup time is in the past.';
  }
  if (time - now > MAX_DAYS_AHEAD * 24 * 60 * 60 * 1000) {
    return `Pickup can be booked up to ${MAX_DAYS_AHEAD} days ahead.`;
  }

  const weekday = DAY_NAMES[time.getDay()];
  const open = hoursForDay(business, time.getDay());
  if (!open) {
    return `The shop is closed on ${weekday}s.`;
  }
  const minuteOfDay = hours * 60 + minutes;
  if (minuteOfDay < open.open || minuteOfDay >= open.close) {
    const row = business.hours.find((entry) => toDayNumbers(entry.days).includes(time.getDay()));
    return `On ${weekday}s the shop is open ${row.open} to ${row.close}.`;
  }
  return null;
}
