// Patient text only ever reaches the page through textContent or value, never as HTML.
const app = document.getElementById('app'), toastEl = document.getElementById('toast');
let me, options, turn = 0, pollTimer, toastTimer;

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') for (const [p, x] of Object.entries(v)) el.style.setProperty(p, x);
    else if (k === 'value') el.value = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat(Infinity).filter(c => c !== undefined && c !== null && c !== false));
  return el;
}
const toast = text => { clearTimeout(toastTimer); toastEl.textContent = text; toastTimer = setTimeout(() => { toastEl.textContent = ''; }, 6000); };

class ApiError extends Error { constructor(status, e) { super(e.message); Object.assign(this, e, { status }); } }
async function post(path, body = {}) {
  let res;
  try { res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }); }
  catch { throw new ApiError(0, { code: 'offline', message: 'Could not reach the clinic service. Check the connection and try again.' }); }
  const data = await res.json();
  if (res.ok) return data;
  if (res.status === 401 && me) showSignIn('You were signed out. Sign in to continue.');
  throw new ApiError(res.status, data.error);
}
const call = (tool, body) => post(`/api/tools/${tool}`, body);

// Clinic-local strings ("2026-12-15T09:00") are formatted as written, without converting time zones.
const asUtc = s => new Date(`${s.length === 10 ? `${s}T00:00` : s}:00Z`);
const fmt = (s, o) => new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', ...o }).format(asUtc(s));
const time = s => fmt(s, { hour: 'numeric', minute: '2-digit' });
const longDate = s => fmt(s, { weekday: 'long', month: 'long', day: 'numeric' });
const shortDate = s => fmt(s, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const birthDate = s => fmt(s, { year: 'numeric', month: 'short', day: 'numeric' });
const moment = ms => new Intl.DateTimeFormat('en-CA', { timeZone: options.timeZone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(ms);
const minutes = s => Number(s.slice(11, 13)) * 60 + Number(s.slice(14, 16));
const addDays = (d, n) => new Date(asUtc(d).getTime() + n * 864e5).toISOString().slice(0, 10);
const money = cents => new Intl.NumberFormat('en-CA', { style: 'currency', currency: 'CAD' }).format(cents / 100);
const clinicNow = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: options.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
};
const fullName = p => `${p.firstName} ${p.lastName}`;
const FLAGS = { unpaid_balance: 'Unpaid balance', message_only: 'Message only', other: 'Note' };
const STATUS = { open: 'Open', in_progress: 'In progress', done: 'Done', booked: 'Booked', cancelled: 'Cancelled' };

let ids = 0;
function field(label, control, hint) {
  control.id ||= `f${++ids}`;
  return h('div', { class: 'field' }, h('label', { for: control.id }, label), hint && h('span', { class: 'hint', id: `${control.id}-hint` }, hint), control);
}
/** Runs a form's action once at a time and shows any refusal beside the field it is about. */
function form(props, children, onsubmit) {
  const error = h('p', { class: 'error', role: 'alert' });
  const el = h('form', { novalidate: true, ...props, onsubmit: async e => {
    e.preventDefault();
    const buttons = [...el.querySelectorAll('button')];
    error.textContent = '';
    for (const x of el.querySelectorAll('[aria-invalid]')) x.removeAttribute('aria-invalid');
    for (const b of buttons) b.disabled = true;
    try { await onsubmit(Object.fromEntries(new FormData(el)), el); }
    catch (err) { fail(el, error, err); }
    finally { for (const b of buttons) b.disabled = false; }
  } }, children);
  const button = el.querySelector('.primary:not(.search *)');
  if (button) (button.closest('.row') ?? button).before(error); else el.append(error);
  return el;
}
function fail(el, error, err) {
  if (!(err instanceof ApiError)) console.error(err);
  error.textContent = err instanceof ApiError ? err.message : 'Something went wrong. Try again.';
  const bad = err.field && el.elements.namedItem(err.field);
  if (bad instanceof Element) { bad.setAttribute('aria-invalid', 'true'); bad.focus(); }
}
function dialog(title, children, label, onsubmit) {
  const d = h('dialog', { 'aria-label': title, onclose: () => d.remove() });
  d.append(form({ class: 'stack' }, [h('h2', {}, title), children, h('div', { class: 'row' }, h('button', { class: 'primary' }, label), h('button', { type: 'button', onclick: () => d.close() }, 'Go back'))],
    async data => { await onsubmit(data); d.remove(); }));
  document.body.append(d);
  d.showModal();
}

// 1. Sign-in
function showSignIn(message) {
  me = undefined; turn++;
  clearInterval(pollTimer);
  document.title = 'Sign in · CallYeah Clinic';
  for (const d of document.querySelectorAll('dialog')) d.remove();
  const username = h('input', { name: 'username', autocomplete: 'username', autocapitalize: 'none', spellcheck: 'false' });
  app.replaceChildren(h('main', { class: 'sign-in' }, form({}, [
    h('div', {}, h('img', { src: '/logo.png', alt: 'CallYeah', width: 480, height: 105 }), h('h1', { tabindex: -1 }, 'Sign in to the clinic')),
    message && h('p', { class: 'notice' }, message),
    field('Username', username),
    field('Password', h('input', { name: 'password', type: 'password', autocomplete: 'current-password' })),
    field('One-time code', h('input', { name: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, class: 'num' }), '6 digits from your authenticator app'),
    h('button', { class: 'primary' }, 'Sign in'),
  ], async data => { await post('/api/sign-in', data); await start(); })));
  username.focus();
}

// Frame and routes
const routes = { day: dayScreen, patients: patientsScreen, patient: patientScreen, book: bookScreen, callbacks: callbacksScreen };
const link = (screen, id, params = {}) => {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v)).toString();
  return `#/${screen}${id ? `/${encodeURIComponent(id)}` : ''}${q ? `?${q}` : ''}`;
};
async function route() {
  if (!me) return;
  const mine = ++turn, [path, query] = location.hash.slice(2).split('?'), [screen, id] = path.split('/');
  const name = Object.hasOwn(routes, screen) ? screen : 'day';
  for (const a of document.querySelectorAll('.top nav a')) {
    if (a.dataset.for.split(' ').includes(name)) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
  }
  let content;
  try { content = await routes[name](id && decodeURIComponent(id), new URLSearchParams(query)); }
  catch (err) {
    if (!me) return;
    if (!(err instanceof ApiError)) console.error(err);
    content = [h('h1', { tabindex: -1 }, 'This page could not be opened'), h('p', {}, err instanceof ApiError ? err.message : 'Something went wrong.'), h('button', { onclick: route }, 'Try again')];
  }
  if (mine !== turn || !me) return;
  document.querySelector('main').replaceChildren(h('div', { class: 'stack' }, content));
  const title = document.querySelector('main h1');
  document.title = `${title.textContent} · CallYeah Clinic`;
  title.focus({ preventScroll: true });
}
const reload = async message => { await route(); if (message) toast(message); };
const go = hash => { if (location.hash === hash) route(); else location.hash = hash; };

async function refreshCount() {
  try {
    const { open } = await call('callback_count'), el = document.querySelector('.count');
    if (el) { el.hidden = !open; el.textContent = open; el.setAttribute('aria-label', `${open} unfinished`); }
  } catch { /* The next check tries again; a lost session already shows the sign-in page. */ }
}

async function start() {
  me = await call('me');
  const signOut = h('button', { class: 'plain', onclick: async () => { await post('/api/sign-out').catch(() => {}); location.hash = ''; showSignIn(); } }, 'Sign out');
  const who = h('div', { class: 'row who' }, h('span', {}, me.name), signOut), logo = h('img', { src: '/logo.png', alt: 'CallYeah Clinic', width: 480, height: 105 });
  if (me.role === 'administrator') {
    document.title = 'CallYeah Clinic';
    return app.replaceChildren(h('header', { class: 'top' }, logo, h('nav'), who),
      h('main', { class: 'stack' }, h('h1', {}, 'This app is for the front desk'), h('p', {}, 'Administrator accounts can’t open patient information, so there is nothing here for you. Managing users isn’t in this app yet.')));
  }
  options = await call('options');
  const nav = (href, label, screens, extra) => h('a', { href, 'data-for': screens }, label, extra);
  app.replaceChildren(h('header', { class: 'top' }, logo, h('nav', { 'aria-label': 'Main' },
    nav('#/day', 'Day schedule', 'day'), nav('#/patients', 'Patients', 'patients patient book'), nav('#/callbacks', 'Callbacks', 'callbacks', h('span', { class: 'count', hidden: true }))), who), h('main'));
  clearInterval(pollTimer);
  pollTimer = setInterval(refreshCount, 30_000);
  refreshCount();
  await route();
}

// 2. Day schedule
async function dayScreen(date = clinicNow().slice(0, 10)) {
  const day = await call('day_schedule', { date }), now = clinicNow();
  const pick = h('input', { type: 'date', value: date, 'aria-label': 'Jump to date', onchange: e => e.target.value && go(link('day', e.target.value)) });
  const bar = h('div', { class: 'day-bar' }, h('h1', { tabindex: -1 }, longDate(date)),
    h('button', { onclick: () => go(link('day', addDays(date, -1))) }, 'Previous day'), h('button', { onclick: () => go(link('day', now.slice(0, 10))) }, 'Today'),
    h('button', { onclick: () => go(link('day', addDays(date, 1))) }, 'Next day'), pick);
  const everything = [...day.hours, ...day.appointments];
  if (!everything.length) return [bar, h('p', { class: 'panel' }, 'No doctors are working this day.')];
  const first = Math.floor(Math.min(...everything.map(x => minutes(x.start))) / 60) * 60, last = Math.ceil(Math.max(...everything.map(x => minutes(x.end))) / 60) * 60;
  const px = m => `calc(var(--quarter) * ${m / 15})`, place = x => ({ top: px(minutes(x.start) - first), height: px(minutes(x.end) - minutes(x.start)) });
  const lane = (...c) => h('div', { class: 'lane', style: { height: px(last - first) } }, c);
  const overlaps = (list, m) => list.some(x => minutes(x.start) < m + 15 && minutes(x.end) > m);
  const hours = []; for (let m = first; m < last; m += 60) hours.push(h('span', { style: { top: px(m - first) } }, time(`${date}T${String(m / 60).padStart(2, '0')}:00`)));
  const columns = day.doctors.map(d => {
    const of = list => list.filter(x => x.doctorId === d.id), open = of(day.hours), blocks = of(day.blocks), visits = of(day.appointments);
    const free = open.map(o => {
      const buttons = [];
      for (let m = minutes(o.start); m < minutes(o.end); m += 15) {
        const at = `${date}T${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        if (at > now && !overlaps(blocks, m) && !overlaps(visits, m))
          buttons.push(h('button', { style: { top: px(m - minutes(o.start)) }, 'aria-label': `Book ${time(at)} with ${d.name}`, onclick: () => go(link('patients', '', { doctor: d.id, at })) }, `Book ${time(at)}`));
      }
      return h('div', { class: 'open', style: place(o) }, buttons);
    });
    return h('section', { class: 'column', 'aria-label': d.name }, h('h2', {}, d.name, !open.length && h('span', { class: 'muted' }, ' (not in)')), lane(free,
      blocks.map(b => h('div', { class: 'blocked', style: place(b) }, h('span', {}, b.reason))),
      visits.map(v => h('a', { class: 'visit', href: link('patient', v.patientId), style: place(v), title: `${time(v.start)} to ${time(v.end)}` },
        h('div', {}, h('strong', {}, v.patientName), ` ${time(v.start)}`), h('div', {}, [STATUS[v.status], v.typeName, ...(v.tags.length ? v.tags : ['No tag'])].join(', ')))),
      now.startsWith(date) && minutes(now) > first && minutes(now) < last && h('div', { class: 'now', style: { top: px(minutes(now) - first) } })));
  });
  return [h('div', {}, bar, h('div', { class: 'day' }, h('div', { class: 'times', 'aria-hidden': 'true' }, h('h2'), lane(hours)), h('div', { class: 'columns' }, columns)))];
}

// 3. Patient search and registration
function readSearch(text) {
  const digits = text.replace(/\D/g, ''), numeric = /^[\d\s()+.-]+$/.test(text);
  if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return [{ dateOfBirth: text }];
  if (numeric && digits.length >= 10) return [{ phone: text }, ...(/^9\d{9}$/.test(digits) ? [{ healthNumber: text }] : [])];
  if (numeric) throw new ApiError(400, { message: 'Enter all 10 digits, or a birth date as YYYY-MM-DD.', field: 'q' });
  return [{ name: text }];
}
const bookingContext = params => ({ doctor: params.get('doctor'), at: params.get('at') });
const toCheck = x => x.needsReview && h('span', { class: 'tag info' }, 'Needs checking');
function patientTable(patients, params) {
  return h('div', { class: 'panel scroll' }, h('table', {}, h('thead', {}, h('tr', {}, ['Name', 'Date of birth', 'Phone', 'Health number', ''].map(x => h('th', { scope: 'col' }, x)))),
    h('tbody', {}, patients.map(p => h('tr', {}, h('td', {}, h('div', { class: 'row' }, h('a', { href: link('patient', p.id) }, fullName(p)), toCheck(p))), h('td', {}, birthDate(p.dateOfBirth)), h('td', { class: 'num' }, p.phone), h('td', { class: 'num' }, p.healthNumber),
      h('td', {}, h('a', { class: 'button', href: link('book', p.id, bookingContext(params)), 'aria-label': `Book for ${fullName(p)}, born ${birthDate(p.dateOfBirth)}` }, 'Book')))))));
}
async function patientsScreen(_, params) {
  const results = h('div', { class: 'stack' }), at = params.get('at'), doctor = options.doctors.find(d => d.id === params.get('doctor'));
  const search = form({ role: 'search' }, h('div', { class: 'search' }, field('Find a patient', h('input', { name: 'q', type: 'search', autocomplete: 'off' }), 'Name, phone, health number, or birth date as YYYY-MM-DD'), h('button', { class: 'primary' }, 'Search')), async ({ q }) => {
    if (!q.trim()) throw new ApiError(400, { message: 'Enter something to search for.', field: 'q' });
    const found = await Promise.all(readSearch(q.trim()).map(x => call('find_patient', x)));
    const patients = [...new Map(found.flatMap(f => f.patients).map(p => [p.id, p])).values()];
    results.replaceChildren(h('p', { role: 'status' }, patients.length ? `${patients.length} ${patients.length === 1 ? 'patient' : 'patients'} found` : 'No patient found. Check the spelling, or register them.'));
    if (patients.length > 1) results.append(h('p', { class: 'notice' }, 'Confirm the date of birth before you choose.'));
    if (patients.length) results.append(patientTable(patients, params));
  });
  return [h('div', { class: 'row between' }, h('h1', { tabindex: -1 }, 'Patients'), h('button', { onclick: () => registerPatient(results, params) }, 'Register a new patient')),
    at && h('p', { class: 'notice' }, `Booking ${time(at)} on ${longDate(at)}${doctor ? ` with ${doctor.name}` : ''}. Find or register the patient.`), search, results];
}
function registerPatient(results, params) {
  const input = (name, label, props = {}, hint) => field(label, h('input', { name, autocomplete: 'off', ...props }), hint), duplicates = h('div', { class: 'stack wide' });
  const address = input('address', 'Address'); address.classList.add('wide');
  const el = form({ class: 'panel stack' }, [h('h2', {}, 'Register a new patient'), h('div', { class: 'form-grid' },
    input('firstName', 'First name'), input('lastName', 'Last name'), input('dateOfBirth', 'Date of birth', { type: 'date', max: clinicNow().slice(0, 10) }),
    input('healthNumber', 'Health number', { inputmode: 'numeric' }, '10 digits, starting with 9'), input('phone', 'Phone', { type: 'tel' }), input('email', 'Email', { type: 'email' }), address, duplicates),
  h('div', { class: 'row' }, h('button', { class: 'primary' }, 'Register patient'), h('button', { type: 'button', onclick: () => results.replaceChildren() }, 'Cancel'))], async data => {
    try {
      const { patient } = await call('register_patient', { ...data, confirmNotDuplicate: data.confirmNotDuplicate === 'on' });
      toast(`${fullName(patient)} is registered`);
      go(params.get('at') ? link('book', patient.id, bookingContext(params)) : link('patient', patient.id));
    } catch (err) {
      if (err.duplicates) duplicates.replaceChildren(h('div', { class: 'notice stop' }, 'This person may already be registered. Open the record below if it’s them.'), patientTable(err.duplicates, params),
        h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'confirmNotDuplicate' }), 'I checked, and this is a different person'));
      throw err;
    }
  });
  results.replaceChildren(el);
  el.elements.firstName.focus();
}

// 4. Patient summary
const flagNotices = flags => flags.filter(f => f.kind !== 'other').map(f => h('div', { class: 'notice stop' }, h('p', {}, h('strong', {}, FLAGS[f.kind]), f.note && `: ${f.note}`)));
async function patientScreen(patientId) {
  const { patient, needsReview, flags, notes, appointments } = await call('get_patient', { patientId }), now = clinicNow();
  const upcoming = appointments.filter(a => a.status === 'booked' && a.start > now), past = appointments.filter(a => !upcoming.includes(a)).reverse();
  const visit = (a, actions) => h('li', { class: 'row between' }, h('div', {}, h('p', {}, h('strong', {}, `${shortDate(a.start)}, ${time(a.start)}`), ` ${a.typeName} with ${a.doctorName}`),
    h('p', { class: 'muted' }, a.status === 'cancelled' ? `Cancelled${a.cancelledBy ? ` by ${a.cancelledBy}` : ''}: ${a.cancelReason ?? 'no reason given'}` : a.tags.join(', ') || 'No tag')), actions);
  const actions = a => h('div', { class: 'row' }, h('a', { class: 'button', href: link('book', patientId, { move: a.id }), 'aria-label': `Move ${shortDate(a.start)}, ${time(a.start)}` }, 'Move'),
    h('button', { 'aria-label': `Cancel ${shortDate(a.start)}, ${time(a.start)}`, onclick: () => dialog('Cancel this appointment?', [h('p', {}, `${shortDate(a.start)}, ${time(a.start)} with ${a.doctorName}. The time opens up for others.`), field('Reason', h('input', { name: 'reason', maxlength: 500 }))], 'Cancel appointment',
      async ({ reason }) => { await call('cancel', { patientId, appointmentId: a.id, reason }); await reload('Appointment cancelled'); }) }, 'Cancel'));
  const editFlag = flag => dialog(flag ? 'Edit flag' : 'Add a flag', [
    field('Flag', h('select', { name: 'kind', disabled: !!flag }, Object.entries(FLAGS).map(([k, v]) => h('option', { value: k, selected: flag?.kind === k }, v)))),
    field('Details', h('textarea', { name: 'note', maxlength: 500, value: flag?.note }))], 'Save flag',
    async data => { await call('set_flag', { patientId, kind: data.kind ?? flag.kind, note: data.note, flagId: flag?.id }); await reload('Flag saved'); });
  const dropFlag = flag => dialog('Remove this flag?', h('p', {}, `${FLAGS[flag.kind]}${flag.note && `: ${flag.note}`}`), 'Remove flag', async () => { await call('remove_flag', { patientId, flagId: flag.id }); await reload('Flag removed'); });
  const facts = [['Date of birth', birthDate(patient.dateOfBirth)], ['Health number', patient.healthNumber], ['Phone', patient.phone], ['Email', patient.email], ['Address', patient.address]];
  return [
    h('div', { class: 'row between' }, h('h1', { tabindex: -1 }, fullName(patient)), h('a', { class: 'button primary', href: link('book', patientId) }, 'Book an appointment')),
    needsReview && h('div', { class: 'notice row between' }, h('p', {}, 'The voice agent registered this patient. Check the details below.'), h('button', { onclick: async () => { await call('mark_reviewed', { patientId }); await reload('Marked as checked'); } }, 'Mark as checked')),
    flagNotices(flags),
    h('div', { class: 'two' }, h('div', { class: 'stack' },
      h('section', { class: 'panel stack' }, h('h2', {}, 'Upcoming'), upcoming.length ? h('ul', { class: 'list' }, upcoming.map(a => visit(a, actions(a)))) : h('p', { class: 'muted' }, 'Nothing booked.')),
      h('section', { class: 'panel stack' }, h('h2', {}, 'Past and cancelled'), past.length ? h('ul', { class: 'list' }, past.map(a => visit(a))) : h('p', { class: 'muted' }, 'None yet.')),
      h('section', { class: 'panel stack' }, h('h2', {}, 'Front-desk notes'), form({ class: 'stack' }, [field('New note', h('textarea', { name: 'text', maxlength: 2000 }), 'Not for clinical information'), h('div', {}, h('button', {}, 'Add note'))],
        async ({ text }) => { await call('add_note', { patientId, text }); await reload('Note added'); }),
      notes.length > 0 && h('ul', { class: 'list' }, notes.map(n => h('li', {}, h('p', { class: 'prose' }, n.text), h('p', { class: 'muted' }, `${n.who}, ${moment(n.at)}`)))))),
    h('div', { class: 'stack' }, h('section', { class: 'panel stack' }, h('h2', {}, 'Details'), h('dl', { class: 'facts' }, facts.map(([k, v]) => [h('dt', {}, k), h('dd', { class: 'num' }, v)]))),
      h('section', { class: 'panel stack' }, h('div', { class: 'row between' }, h('h2', {}, 'Flags'), h('button', { onclick: () => editFlag() }, 'Add a flag')),
        flags.length ? h('ul', { class: 'list' }, flags.map(f => h('li', {}, h('p', { class: 'prose' }, h('strong', {}, FLAGS[f.kind]), f.note && `: ${f.note}`),
          h('div', { class: 'row' }, h('button', { class: 'plain', 'aria-label': `Edit flag: ${FLAGS[f.kind]}`, onclick: () => editFlag(f) }, 'Edit'), h('button', { class: 'plain', 'aria-label': `Remove flag: ${FLAGS[f.kind]}`, onclick: () => dropFlag(f) }, 'Remove'))))) : h('p', { class: 'muted' }, 'No flags.')))),
  ];
}

// 5. Booking, and moving a booking
async function bookScreen(patientId, params) {
  const { patient, needsReview, flags, appointments } = await call('get_patient', { patientId }), moving = params.get('move') && appointments.find(a => a.id === params.get('move'));
  if (params.get('move') && !moving) throw new ApiError(404, { message: 'That appointment was not found.' });
  const at = params.get('at'), typeSelect = h('select', { name: 'typeId' }, options.types.map(t => h('option', { value: t.id }, `${t.name} (${t.minutes} min)`)));
  const doctorSelect = h('select', { name: 'doctorId' }, h('option', { value: '' }, 'Any doctor'), options.doctors.map(d => h('option', { value: d.id, selected: d.id === (moving?.doctorId ?? params.get('doctor')) }, d.name)));
  const from = h('input', { type: 'date', name: 'fromDate', min: clinicNow().slice(0, 10), value: at?.slice(0, 10) ?? clinicNow().slice(0, 10) }), slotBox = h('div', { class: 'slots' }), rules = h('div', { class: 'stack' }), fee = h('div');
  const type = () => options.types.find(t => t.id === (moving?.typeId ?? typeSelect.value));
  const needsTags = !moving || !moving.tags.length;
  let search = 0;
  async function loadSlots() {
    const mine = ++search;
    slotBox.replaceChildren(h('p', { class: 'muted' }, 'Looking for open times'));
    let slots;
    try { ({ slots } = await call('find_slots', { patientId, typeId: type().id, fromDate: from.value || clinicNow().slice(0, 10), days: 7, doctorId: doctorSelect.value })); }
    catch (err) { if (mine === search) slotBox.replaceChildren(h('p', { class: 'error', role: 'alert' }, err.message)); return; }
    if (mine !== search) return;
    if (!slots.length) return slotBox.replaceChildren(h('p', {}, 'No open times in these 7 days. Try a later date or another doctor.'));
    const groups = Map.groupBy(slots, s => `${s.start.slice(0, 10)}|${s.doctorName}`);
    slotBox.replaceChildren(...[...groups].map(([key, list]) => h('div', {}, h('h3', {}, `${longDate(key.slice(0, 10))}, ${key.slice(11)}`),
      h('div', { class: 'chips' }, list.map(s => h('label', { class: 'chip' }, h('input', { type: 'radio', name: 'offer', value: s.offer, checked: s.start === at && s.doctorId === doctorSelect.value }), h('span', { class: 'num' }, time(s.start))))))));
    slotBox.querySelector('input:checked')?.scrollIntoView({ block: 'nearest' });
  }
  function showRules() {
    const family = !moving && type().familyDoctorRequest, needsReason = family || flags.some(f => f.kind !== 'other');
    rules.replaceChildren(...flagNotices(flags), ...(family ? [h('div', { class: 'notice' }, h('p', {}, 'Send the website questionnaire instead of booking: '), h('a', { href: options.questionnaireUrl, target: '_blank', rel: 'noopener noreferrer' }, options.questionnaireUrl))] : []),
      ...(needsReason ? [field('Reason to book anyway', h('input', { name: 'overrideReason', maxlength: 500 }), 'Saved in the activity log with your name')] : []));
    const cents = !moving && type().feeCents;
    fee.replaceChildren(...(cents ? [h('label', { class: 'check notice' }, h('input', { type: 'checkbox', name: 'feeConfirmed' }), h('span', {}, `I told the patient the fee is ${money(cents)}, and they agreed`))] : []));
  }
  typeSelect.addEventListener('change', () => { showRules(); loadSlots(); });
  for (const x of [doctorSelect, from]) x.addEventListener('change', loadSlots);
  showRules(); loadSlots();

  const submit = form({ class: 'two' }, [
    h('div', { class: 'panel stack' }, h('div', { class: 'form-grid' }, !moving && field('Appointment type', typeSelect), field('Doctor', doctorSelect), field('From', from)), h('fieldset', {}, h('legend', {}, 'Open times'), slotBox)),
    h('div', { class: 'panel stack' }, h('dl', { class: 'facts' }, h('dt', {}, 'Patient'), h('dd', { class: 'row' }, fullName(patient), toCheck({ needsReview })), h('dt', {}, 'Born'), h('dd', {}, birthDate(patient.dateOfBirth)), h('dt', {}, 'Phone'), h('dd', { class: 'num' }, patient.phone)),
      rules, needsTags && h('fieldset', {}, h('legend', {}, 'Tags ', h('span', { class: 'hint' }, 'Choose at least one')), h('div', { class: 'chips' }, options.tags.map(t => h('label', { class: 'chip' }, h('input', { type: 'checkbox', name: 'tags', value: t }), h('span', {}, t))))),
      fee, h('button', { class: 'primary' }, moving ? 'Move appointment' : 'Book appointment')),
  ], async (data, el) => {
    if (!data.offer) throw new ApiError(400, { message: 'Choose an open time.' });
    const body = { patientId, offer: data.offer, overrideReason: data.overrideReason };
    try {
      const done = moving ? await call('reschedule', { ...body, appointmentId: moving.id, tags: new FormData(el).getAll('tags') })
        : await call('book', { ...body, typeId: type().id, tags: new FormData(el).getAll('tags'), feeConfirmed: data.feeConfirmed === 'on' });
      const { start, doctorName } = done.appointment;
      toast(done.oldTimeReleased === false ? 'Moved, but the old time is still held. A callback was added so someone can cancel it.' : `${moving ? 'Moved to' : 'Booked'} ${shortDate(start)}, ${time(start)} with ${doctorName}`);
      go(link('day', start.slice(0, 10)));
    } catch (err) {
      if (err.code === 'slot_taken' || err.code === 'invalid_offer') loadSlots();
      if (err.code === 'rule') err.message = 'Give a reason to book anyway.', err.field = 'overrideReason';
      throw err;
    }
  });
  return [h('h1', { tabindex: -1 }, moving ? `Move ${fullName(patient)}’s appointment` : `Book for ${fullName(patient)}`),
    moving && h('p', { class: 'notice' }, `Now: ${moving.typeName} with ${moving.doctorName}, ${shortDate(moving.start)}, ${time(moving.start)}. It’s kept until the new time is booked.`), submit];
}

// 6. Callback inbox
async function callbacksScreen() {
  const { callbacks, waiting } = await call('list_callbacks');
  refreshCount();
  const card = c => {
    const owner = h('select', {}, h('option', { value: '' }, 'Nobody'), options.staff.map(s => h('option', { value: s.id, selected: s.id === c.owner?.id }, s.name)));
    const status = h('select', {}, ['open', 'in_progress', 'done'].map(k => [k, STATUS[k]]).map(([k, v]) => h('option', { value: k, selected: k === c.status }, v)));
    const save = async () => {
      try { await call('update_callback', { callbackId: c.id, status: status.value, ownerId: owner.value }); await reload('Callback updated'); }
      catch (err) { toast(err.message); }
    };
    for (const x of [owner, status]) x.addEventListener('change', save);
    return h('article', { class: 'panel two' }, h('div', { class: 'stack' },
      h('div', {}, h('div', { class: 'row' }, h('h2', {}, c.callerName), h('span', { class: `tag ${{ open: 'warn', in_progress: 'info', done: 'ok' }[c.status]}` }, STATUS[c.status])), h('p', { class: 'muted' }, moment(c.at), ' · ', h('a', { href: `tel:${c.phone.replace(/[^\d+]/g, '')}`, class: 'num' }, c.phone))),
      h('p', { class: 'prose' }, c.summary), c.hasTranscript && transcriptOf(c), c.patientId && h('p', {}, h('a', { href: link('patient', c.patientId) }, 'Open patient'), ' ', toCheck(c))),
    h('div', { class: 'form-grid' }, field('Owner', owner), field('Status', status)));
  };
  const transcriptOf = c => {
    const text = h('p', { class: 'prose' }, 'Loading…'), box = h('details', {}, h('summary', {}, 'Transcript'), text);
    let loaded = false;
    box.addEventListener('toggle', async () => {
      if (!box.open || loaded) return;
      loaded = true;
      try { text.textContent = (await call('get_transcript', { callbackId: c.id })).transcript; }
      catch (err) { loaded = false; text.textContent = err.message; }
    });
    return box;
  };
  const done = callbacks.filter(c => c.status === 'done'), todo = callbacks.filter(c => c.status !== 'done');
  return [h('h1', { tabindex: -1 }, 'Callbacks'), todo.length ? todo.map(card) : h('p', { class: 'panel' }, 'Nothing is waiting.'),
    waiting > todo.length && h('p', { class: 'notice' }, `Showing the oldest ${todo.length} of ${waiting}. Finish some to see the rest.`), done.length > 0 && h('h2', {}, 'Done'), done.map(card)];
}

addEventListener('hashchange', route);
start().catch(err => { if (err.status === 401) showSignIn(); else { showSignIn(); toast(err.message); } });
