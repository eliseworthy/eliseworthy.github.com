(function () {
  'use strict';

  // The Apps Script web app URL (ends in /exec). Empty means preview mode:
  // sample times, and nothing gets booked.
  var BOOKING_API = 'https://script.google.com/macros/s/AKfycbw2wt486ogMbEArGa9DsbfwsbmFTyxnUGJjyl8T1vo1RcrXrvtHVSZ9LO7dewDrcTN6/exec';

  var HOST_TZ = 'America/Los_Angeles';
  var TYPES = {
    quick:   { title: 'Quick chat',      minutes: 15, step: 15 },
    intro:   { title: 'Intro call',      minutes: 30, step: 30 },
    session: { title: 'Working session', minutes: 60, step: 30 },
  };

  var state = { type: null, slots: [], byDay: {}, days: [], day: null, month: null, slot: null, tz: guessTz(), request: 0 };
  var $ = function (id) { return document.getElementById(id); };

  // ---------------------------------------------------------------------------
  // Time helpers
  // ---------------------------------------------------------------------------

  function guessTz() {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || HOST_TZ; } catch (e) { return HOST_TZ; }
  }

  function parts(ms, tz, opts) {
    var out = {};
    new Intl.DateTimeFormat('en-US', Object.assign({ timeZone: tz }, opts)).formatToParts(new Date(ms))
      .forEach(function (p) { out[p.type] = p.value; });
    return out;
  }

  function dayKey(ms, tz) {
    var p = parts(ms, tz, { year: 'numeric', month: '2-digit', day: '2-digit' });
    return p.year + '-' + p.month + '-' + p.day;
  }

  function keyToUtcNoon(key) {
    var k = key.split('-').map(Number);
    return Date.UTC(k[0], k[1] - 1, k[2] || 1, 12);
  }

  function fmtDay(key) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(keyToUtcNoon(key));
  }

  function fmtMonth(monthKey) {
    return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(keyToUtcNoon(monthKey + '-01'));
  }

  function fmtTime(ms, tz) {
    return new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: 'numeric', minute: '2-digit' }).format(new Date(ms));
  }

  function tzName(tz, ms) {
    return parts(ms, tz, { timeZoneName: 'long' }).timeZoneName || tz.replace(/_/g, ' ');
  }

  function describeSlot(iso) {
    var start = Date.parse(iso);
    var end = start + TYPES[state.type].minutes * 60000;
    return fmtDay(dayKey(start, state.tz)) + ', ' + fmtTime(start, state.tz) + ' to ' + fmtTime(end, state.tz) +
      ' ' + tzName(state.tz, start);
  }

  // Wall-clock time in a zone to a UTC timestamp.
  function zonedToUtc(y, m, d, h, min, tz) {
    var guess = Date.UTC(y, m - 1, d, h, min);
    var t = guess;
    for (var i = 0; i < 2; i++) {
      var p = parts(t, tz, { hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      var asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute);
      t = guess - (asUtc - Math.floor(t / 60000) * 60000);
    }
    return t;
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  function api(method, payload) {
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 20000);
    var req = method === 'GET'
      ? fetch(BOOKING_API + '?' + new URLSearchParams(payload).toString(), { signal: ctrl.signal })
      : fetch(BOOKING_API, { method: 'POST', body: JSON.stringify(payload), signal: ctrl.signal });
    return req.then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    }).finally(function () { clearTimeout(timer); });
  }

  // Preview mode: weekdays 9 to 5 Pacific for three weeks, with some times taken.
  function previewSlots(type) {
    var t = TYPES[type];
    var now = Date.now();
    var slots = [];
    for (var i = 1; i <= 22; i++) {
      var key = dayKey(now + i * 86400000, HOST_TZ).split('-').map(Number);
      var dow = new Date(Date.UTC(key[0], key[1] - 1, key[2])).getUTCDay();
      if (dow === 0 || dow === 6) continue;
      for (var mins = 9 * 60; mins + t.minutes <= 17 * 60; mins += t.step) {
        var start = zonedToUtc(key[0], key[1], key[2], Math.floor(mins / 60), mins % 60, HOST_TZ);
        var taken = ((key[2] * 7 + Math.floor(mins / 60) * 3) % 5) < 2; // deterministic "busy" pattern
        if (start > now + 86400000 && !taken) slots.push(new Date(start).toISOString());
      }
    }
    return new Promise(function (resolve) {
      setTimeout(function () { resolve({ ok: true, slots: slots }); }, 350);
    });
  }

  function loadSlots(message) {
    var request = ++state.request;
    state.slot = null;
    $('picker').hidden = true;
    showStatus('Finding open times…');

    var load = BOOKING_API ? api('GET', { action: 'slots', type: state.type }) : previewSlots(state.type);
    load.then(function (data) {
      if (request !== state.request) return;
      if (!data.ok) throw new Error(data.error || 'Unknown error');
      state.slots = data.slots || [];
      if (!state.slots.length) {
        showStatus('No open times in the next three weeks. <a href="https://www.linkedin.com/in/eliseworthy/">Message me on LinkedIn</a> and we’ll find a time.', true);
        return;
      }
      groupSlots();
      state.day = state.days[0];
      state.month = state.day.slice(0, 7);
      hideStatus();
      $('picker').hidden = false;
      renderCalendar();
      renderTimes();
      if (message) showStatus(message);
      else $('live').textContent = 'Open times loaded. The first available day is ' + fmtDay(state.day) + '.';
    }).catch(function () {
      if (request !== state.request) return;
      showStatus('Couldn’t load open times. <button type="button" class="link-button" id="retry">Try again</button> or <a href="https://www.linkedin.com/in/eliseworthy/">message me on LinkedIn</a>.', true);
      $('retry').addEventListener('click', function () { loadSlots(); });
    });
  }

  function groupSlots() {
    state.byDay = {};
    state.slots.forEach(function (iso) {
      var key = dayKey(Date.parse(iso), state.tz);
      (state.byDay[key] = state.byDay[key] || []).push(iso);
    });
    state.days = Object.keys(state.byDay).sort();
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function showStep(name) {
    ['type', 'time', 'details', 'done'].forEach(function (s) { $('step-' + s).hidden = s !== name; });
    var heading = $('h-' + name);
    if (heading && document.readyState === 'complete') heading.focus({ preventScroll: false });
  }

  function showStatus(html, isProblem) {
    var el = $('time-status');
    el.innerHTML = html;
    el.classList.toggle('is-problem', !!isProblem);
    el.hidden = false;
    $('live').textContent = el.textContent;
  }

  function hideStatus() { $('time-status').hidden = true; }

  function renderCalendar() {
    var months = state.days.map(function (d) { return d.slice(0, 7); });
    var first = months[0];
    var last = months[months.length - 1];
    var ym = state.month.split('-').map(Number);

    $('month-label').textContent = fmtMonth(state.month);
    $('prev-month').disabled = state.month <= first;
    $('next-month').disabled = state.month >= last;

    var grid = $('cal-days');
    grid.innerHTML = '';
    var lead = new Date(Date.UTC(ym[0], ym[1] - 1, 1)).getUTCDay();
    var count = new Date(Date.UTC(ym[0], ym[1], 0)).getUTCDate();
    for (var i = 0; i < lead; i++) grid.appendChild(document.createElement('span'));

    for (var d = 1; d <= count; d++) {
      var key = state.month + '-' + (d < 10 ? '0' + d : d);
      var open = state.byDay[key];
      var el;
      if (open) {
        el = document.createElement('button');
        el.type = 'button';
        el.className = 'cal-day is-open';
        el.dataset.day = key;
        el.setAttribute('aria-pressed', key === state.day ? 'true' : 'false');
        el.setAttribute('aria-label', fmtDay(key) + ', ' + open.length + ' open time' + (open.length === 1 ? '' : 's'));
      } else {
        el = document.createElement('span');
        el.className = 'cal-day';
      }
      el.textContent = d;
      grid.appendChild(el);
    }
  }

  function renderTimes() {
    var list = state.byDay[state.day] || [];
    $('day-label').textContent = fmtDay(state.day);
    var wrap = $('times');
    wrap.innerHTML = '';
    list.forEach(function (iso) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'time';
      b.dataset.slot = iso;
      b.textContent = fmtTime(Date.parse(iso), state.tz);
      wrap.appendChild(b);
    });
  }

  function populateTimeZones() {
    var zones;
    try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) { zones = []; }
    if (zones.indexOf(state.tz) === -1) zones.push(state.tz);
    if (zones.indexOf(HOST_TZ) === -1) zones.push(HOST_TZ);
    zones.sort();
    var select = $('tz');
    zones.forEach(function (z) {
      var o = document.createElement('option');
      o.value = z;
      o.textContent = z.replace(/_/g, ' ').replace(/\//g, ' / ');
      if (z === state.tz) o.selected = true;
      select.appendChild(o);
    });
  }

  // ---------------------------------------------------------------------------
  // Flow
  // ---------------------------------------------------------------------------

  function chooseType(type) {
    state.type = type;
    var t = TYPES[type];
    $('choice-type').textContent = t.title + ', ' + t.minutes + ' minutes';
    $('submit').textContent = 'Book ' + t.title.toLowerCase();
    showStep('time');
    loadSlots();
  }

  function chooseSlot(iso) {
    state.slot = iso;
    $('choice-when').textContent = TYPES[state.type].title + ', ' + describeSlot(iso);
    $('form-error').hidden = true;
    showStep('details');
  }

  function submitBooking(e) {
    e.preventDefault();
    var name = $('name').value.trim();
    var email = $('email').value.trim();
    var error = !name ? 'Please enter your name.'
      : !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? 'Please enter a valid email address.' : '';
    if (error) return showFormError(error);

    var payload = {
      type: state.type, start: state.slot, name: name, email: email,
      notes: $('notes').value.trim(), website: $('website').value,
    };
    var button = $('submit');
    var label = button.textContent;
    button.disabled = true;
    button.textContent = 'Booking…';
    $('form-error').hidden = true;

    var send = BOOKING_API ? api('POST', payload)
      : new Promise(function (resolve) { setTimeout(function () { resolve({ ok: true }); }, 700); });

    send.then(function (res) {
      if (res.ok) return showDone(payload, res);
      if (res.code === 'slot_unavailable') {
        showStep('time');
        return loadSlots('That time was just taken. Here are the latest open times.');
      }
      showFormError(res.error || 'Something went wrong. Please try again.');
    }).catch(function () {
      showFormError('Couldn’t reach the calendar. Please try again, or message me on LinkedIn.');
    }).finally(function () {
      button.disabled = false;
      button.textContent = label;
    });
  }

  function showFormError(msg) {
    var el = $('form-error');
    el.textContent = msg;
    el.hidden = false;
  }

  function showDone(payload, res) {
    var call = res && res.meetingType === 'zoom' ? 'the Zoom link'
      : res && res.meetingType === 'meet' ? 'a Google Meet link' : 'the video call link';
    $('done-summary').textContent = TYPES[state.type].title + ' with Elise Worthy on ' + describeSlot(payload.start) + '.';
    $('done-invite').textContent = BOOKING_API
      ? 'A calendar invite with ' + call + ' is on its way to ' + payload.email + '.'
      : 'Preview mode, so nothing was booked. Once the calendar is connected, an invite goes to ' + payload.email + '.';
    showStep('done');
  }

  // ---------------------------------------------------------------------------
  // Wiring
  // ---------------------------------------------------------------------------

  document.addEventListener('DOMContentLoaded', function () {
    if (!BOOKING_API) $('preview-notice').hidden = false;
    populateTimeZones();

    document.querySelectorAll('.type-option').forEach(function (b) {
      b.addEventListener('click', function () { chooseType(b.dataset.type); });
    });
    document.querySelectorAll('[data-goto]').forEach(function (b) {
      b.addEventListener('click', function () { showStep(b.dataset.goto); });
    });

    $('cal-days').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-day]');
      if (!b) return;
      state.day = b.dataset.day;
      renderCalendar();
      renderTimes();
      $('live').textContent = (state.byDay[state.day] || []).length + ' open times on ' + fmtDay(state.day);
    });
    $('times').addEventListener('click', function (e) {
      var b = e.target.closest('button[data-slot]');
      if (b) chooseSlot(b.dataset.slot);
    });
    $('prev-month').addEventListener('click', function () { shiftMonth(-1); });
    $('next-month').addEventListener('click', function () { shiftMonth(1); });
    $('tz').addEventListener('change', function (e) {
      state.tz = e.target.value;
      if (!state.slots.length) return;
      groupSlots();
      if (!state.byDay[state.day]) state.day = state.days[0];
      state.month = state.day.slice(0, 7);
      renderCalendar();
      renderTimes();
    });
    $('details-form').addEventListener('submit', submitBooking);

    // Direct links like /book/?type=intro skip the first step.
    var preset = new URLSearchParams(location.search).get('type');
    if (TYPES[preset]) chooseType(preset);
  });

  function shiftMonth(delta) {
    var ym = state.month.split('-').map(Number);
    var d = new Date(Date.UTC(ym[0], ym[1] - 1 + delta, 1));
    state.month = d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0');
    var inMonth = state.days.filter(function (k) { return k.slice(0, 7) === state.month; });
    if (inMonth.length) state.day = inMonth[0];
    renderCalendar();
    renderTimes();
  }
})();
