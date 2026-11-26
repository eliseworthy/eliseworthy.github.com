/**
 * Booking backend for eliseworthy.com/book
 *
 * A Google Apps Script web app that runs in Elise's Google account. It:
 *   - lists open times (GET ?action=slots&type=intro), using free/busy only,
 *     so visitors never see what's on the calendar, just when it's open;
 *   - books a time (POST), creating a Calendar event with a Google Meet link
 *     and emailing the guest an invite.
 *
 * Deploy: Deploy > New deployment > Web app,
 *         Execute as: Me, Who has access: Anyone.
 * Settings live in CONFIG below. After editing, use
 * Deploy > Manage deployments > Edit > Version: New version, so the
 * web app URL stays the same.
 *
 * Video call link: set a Script Property named MEETING_URL (Project Settings >
 * Script Properties) to a Zoom or other meeting room link, and every booking
 * uses it. It lives there, not in this file, so it stays out of the public repo.
 * Without it, each booking gets its own Google Meet link.
 */

const CONFIG = {
  timeZone: 'America/Los_Angeles',
  calendarId: 'primary',            // where bookings are created
  busyCalendarIds: ['primary'],     // calendars whose busy times block bookings
  workDays: [1, 2, 3, 4, 5],        // 0 = Sunday ... 6 = Saturday
  dayStart: '09:00',
  dayEnd: '17:00',
  minNoticeHours: 24,               // no same-day surprises
  daysAhead: 21,                    // how far out people can book
  bufferMinutes: 0,                 // padding around existing events
  maxBookingsPerDay: 10,            // spam guard: new bookings created per day
  maxBookingsPerEmail: 2,           // spam guard: per guest email per 24 hours
  meetingTypes: {
    quick:   { title: 'Quick chat',      minutes: 15, step: 15 },
    intro:   { title: 'Intro call',      minutes: 30, step: 30 },
    session: { title: 'Working session', minutes: 60, step: 30 },
  },
};

const OWNER_NAME = 'Elise Worthy';

// ---------------------------------------------------------------------------
// Web app entry points
// ---------------------------------------------------------------------------

function doGet(e) {
  const p = (e && e.parameter) || {};
  try {
    if (p.action === 'slots') {
      const type = CONFIG.meetingTypes[p.type] ? p.type : null;
      if (!type) return json_({ ok: false, error: 'Unknown meeting type.' });

      const cache = CacheService.getScriptCache();
      const cached = cache.get(slotsCacheKey_(type));
      if (cached) return ContentService.createTextOutput(cached).setMimeType(ContentService.MimeType.JSON);

      const out = JSON.stringify({
        ok: true,
        type: type,
        minutes: CONFIG.meetingTypes[type].minutes,
        timeZone: CONFIG.timeZone,
        slots: getOpenSlots_(type, new Date()),
      });
      cache.put(slotsCacheKey_(type), out, 60);
      return ContentService.createTextOutput(out).setMimeType(ContentService.MimeType.JSON);
    }
    return json_({ ok: true, service: 'eliseworthy.com booking' });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: "Couldn't load open times. Please try again in a minute." });
  }
}

function doPost(e) {
  let body;
  try {
    body = JSON.parse(e.postData.contents);
  } catch (err) {
    return json_({ ok: false, error: 'Invalid request.' });
  }

  // Honeypot: real people never see or fill this field.
  if (body.website) return json_({ ok: true });

  const input = validateBooking_(body);
  if (input.error) return json_({ ok: false, error: input.error });

  if (!underLimits_(input.email)) {
    return json_({ ok: false, error: "Too many bookings right now. Please message Elise on LinkedIn instead." });
  }

  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) {
    return json_({ ok: false, error: 'The calendar is busy. Please try again in a moment.' });
  }
  try {
    const openSlots = getOpenSlots_(input.type, new Date());
    if (openSlots.indexOf(input.start.toISOString()) === -1) {
      return json_({ ok: false, code: 'slot_unavailable', error: 'Sorry, that time was just taken. Please pick another.' });
    }

    const created = createBookingEvent_(input);
    const call = callDetails_(created);
    countBooking_(input.email);
    clearSlotsCache_();
    notifyOwner_(input, created, call);

    return json_({
      ok: true,
      title: CONFIG.meetingTypes[input.type].title,
      start: input.start.toISOString(),
      end: input.end.toISOString(),
      meetingType: call.type,
    });
  } catch (err) {
    console.error(err);
    return json_({ ok: false, error: "Something went wrong and the booking wasn't made. Please try again." });
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------------------
// Availability
// ---------------------------------------------------------------------------

/** Returns open start times (ISO strings, UTC) for a meeting type. */
function getOpenSlots_(type, now) {
  const mt = CONFIG.meetingTypes[type];
  const tz = CONFIG.timeZone;
  const earliest = now.getTime() + CONFIG.minNoticeHours * 3600 * 1000;

  const windows = workWindows_(now);
  if (!windows.length) return [];

  const busy = getBusy_(new Date(windows[0][0]), new Date(windows[windows.length - 1][1]));
  const pad = CONFIG.bufferMinutes * 60 * 1000;
  const dur = mt.minutes * 60 * 1000;
  const step = mt.step * 60 * 1000;

  const slots = [];
  windows.forEach(function (w) {
    for (let t = w[0]; t + dur <= w[1]; t += step) {
      if (t < earliest) continue;
      const clash = busy.some(function (b) { return t < b[1] + pad && t + dur > b[0] - pad; });
      if (!clash) slots.push(new Date(t).toISOString());
    }
  });
  return slots;
}

/** Working-hours windows [startMs, endMs] for each bookable day, in CONFIG.timeZone. */
function workWindows_(now) {
  const tz = CONFIG.timeZone;
  const seen = {};
  const windows = [];
  // Step in 12-hour increments so daylight saving changes never skip a date.
  for (let i = 0; i <= CONFIG.daysAhead * 2 + 1; i++) {
    const d = new Date(now.getTime() + i * 12 * 3600 * 1000);
    const ymd = Utilities.formatDate(d, tz, 'yyyy-MM-dd');
    if (seen[ymd]) continue;
    seen[ymd] = true;
    const dow = Number(Utilities.formatDate(d, tz, 'u')) % 7; // 'u' is 1 (Mon) to 7 (Sun)
    if (CONFIG.workDays.indexOf(dow) === -1) continue;
    const start = Utilities.parseDate(ymd + ' ' + CONFIG.dayStart, tz, 'yyyy-MM-dd HH:mm').getTime();
    const end = Utilities.parseDate(ymd + ' ' + CONFIG.dayEnd, tz, 'yyyy-MM-dd HH:mm').getTime();
    if (end - now.getTime() > CONFIG.daysAhead * 24 * 3600 * 1000 + 24 * 3600 * 1000) continue;
    windows.push([start, end]);
  }
  return windows;
}

/** Busy intervals [startMs, endMs] across CONFIG.busyCalendarIds. */
function getBusy_(timeMin, timeMax) {
  const res = Calendar.Freebusy.query({
    timeMin: timeMin.toISOString(),
    timeMax: timeMax.toISOString(),
    timeZone: CONFIG.timeZone,
    items: CONFIG.busyCalendarIds.map(function (id) { return { id: id }; }),
  });
  const busy = [];
  Object.keys(res.calendars || {}).forEach(function (id) {
    const cal = res.calendars[id];
    if (cal.errors && cal.errors.length) {
      throw new Error('Free/busy failed for ' + id + ': ' + JSON.stringify(cal.errors));
    }
    (cal.busy || []).forEach(function (b) { busy.push([Date.parse(b.start), Date.parse(b.end)]); });
  });
  return busy;
}

// ---------------------------------------------------------------------------
// Booking
// ---------------------------------------------------------------------------

function validateBooking_(body) {
  const type = typeof body.type === 'string' && CONFIG.meetingTypes[body.type] ? body.type : null;
  if (!type) return { error: 'Please pick a meeting type.' };

  const name = String(body.name || '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > 100) return { error: 'Please enter your name (up to 100 characters).' };

  const email = String(body.email || '').trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]{2,}$/.test(email)) {
    return { error: 'Please enter a valid email address.' };
  }

  const notes = String(body.notes || '').trim();
  if (notes.length > 2000) return { error: 'Please keep notes under 2,000 characters.' };

  const start = new Date(String(body.start || ''));
  if (isNaN(start.getTime())) return { error: 'Please pick a time.' };
  const end = new Date(start.getTime() + CONFIG.meetingTypes[type].minutes * 60 * 1000);

  return { type: type, name: name, email: email, notes: notes, start: start, end: end };
}

/** The shared meeting room link from Script Properties, or null to use Google Meet. */
function meetingUrl_() {
  const url = String(PropertiesService.getScriptProperties().getProperty('MEETING_URL') || '').trim();
  return /^https:\/\//.test(url) ? url : null;
}

/** Which video call a created event uses: { type: 'zoom' | 'meet' | 'link' | null, url }. */
function callDetails_(created) {
  const url = meetingUrl_();
  if (url) return { type: /zoom\.us\//.test(url) ? 'zoom' : 'link', url: url };
  return created.hangoutLink ? { type: 'meet', url: created.hangoutLink } : { type: null, url: null };
}

function createBookingEvent_(input) {
  const mt = CONFIG.meetingTypes[input.type];
  const room = meetingUrl_();
  const description = [];
  if (room) description.push('Join the video call: ' + room, '');
  description.push(
    'Booked via eliseworthy.com/book',
    '',
    'Name: ' + input.name,
    'Email: ' + input.email
  );
  if (input.notes) description.push('', 'Notes:', input.notes);

  const event = {
    summary: mt.title + ': ' + input.name + ' and ' + OWNER_NAME,
    description: description.join('\n'),
    start: { dateTime: input.start.toISOString(), timeZone: CONFIG.timeZone },
    end: { dateTime: input.end.toISOString(), timeZone: CONFIG.timeZone },
    attendees: [{ email: input.email, displayName: input.name }],
    guestsCanModify: false,
    reminders: { useDefault: true },
    extendedProperties: { private: { bookedVia: 'eliseworthy.com/book', meetingType: input.type } },
  };

  if (room) {
    event.location = room;
    return Calendar.Events.insert(event, CONFIG.calendarId, { sendUpdates: 'all' });
  }

  event.conferenceData = {
    createRequest: {
      requestId: Utilities.getUuid(),
      conferenceSolutionKey: { type: 'hangoutsMeet' },
    },
  };
  return Calendar.Events.insert(event, CONFIG.calendarId, { conferenceDataVersion: 1, sendUpdates: 'all' });
}

function notifyOwner_(input, created, call) {
  try {
    const mt = CONFIG.meetingTypes[input.type];
    const when = Utilities.formatDate(input.start, CONFIG.timeZone, "EEEE, MMMM d 'at' h:mm a z");
    const lines = [
      input.name + ' (' + input.email + ') booked a ' + mt.minutes + '-minute ' + mt.title.toLowerCase() + '.',
      '',
      'When: ' + when,
    ];
    if (call && call.url) lines.push('Video call: ' + call.url);
    if (input.notes) lines.push('', 'Notes:', input.notes);
    if (created.htmlLink) lines.push('', 'Event: ' + created.htmlLink);
    MailApp.sendEmail({
      to: Session.getEffectiveUser().getEmail(),
      subject: 'New booking: ' + mt.title + ' with ' + input.name,
      body: lines.join('\n'),
    });
  } catch (err) {
    console.error('Owner email failed', err); // the booking itself still stands
  }
}

// ---------------------------------------------------------------------------
// Limits and caching
// ---------------------------------------------------------------------------

function underLimits_(email) {
  const props = PropertiesService.getScriptProperties();
  const today = Utilities.formatDate(new Date(), CONFIG.timeZone, 'yyyy-MM-dd');
  const daily = Number(props.getProperty('bookings:' + today) || 0);
  if (daily >= CONFIG.maxBookingsPerDay) return false;

  const perEmail = Number(CacheService.getScriptCache().get('email:' + email) || 0);
  return perEmail < CONFIG.maxBookingsPerEmail;
}

function countBooking_(email) {
  const props = PropertiesService.getScriptProperties();
  const today = Utilities.formatDate(new Date(), CONFIG.timeZone, 'yyyy-MM-dd');
  const key = 'bookings:' + today;
  props.setProperty(key, String(Number(props.getProperty(key) || 0) + 1));
  props.getKeys().forEach(function (k) {
    if (k.indexOf('bookings:') === 0 && k !== key) props.deleteProperty(k); // keep only today's count
  });

  const cache = CacheService.getScriptCache();
  const perEmail = Number(cache.get('email:' + email) || 0);
  cache.put('email:' + email, String(perEmail + 1), 6 * 3600); // 6 hours, the cache maximum
}

function slotsCacheKey_(type) {
  return 'slots:' + type;
}

function clearSlotsCache_() {
  CacheService.getScriptCache().removeAll(Object.keys(CONFIG.meetingTypes).map(slotsCacheKey_));
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// Run this once from the editor (select "authorize" and click Run) to grant
// permissions and check that free/busy works before deploying.
// ---------------------------------------------------------------------------

function authorize() {
  const slots = getOpenSlots_('intro', new Date());
  console.log('Open 30-minute slots in the next ' + CONFIG.daysAhead + ' days: ' + slots.length);
  console.log('First few: ' + slots.slice(0, 3).join(', '));
  console.log('Owner email: ' + Session.getEffectiveUser().getEmail());
  console.log('Video call: ' + (meetingUrl_() ? 'MEETING_URL is set, bookings use it' : 'no MEETING_URL, bookings get Google Meet links'));
}
