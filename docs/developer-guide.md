# Developer guide

How the CallYeah Clinic code is laid out, how to connect to it, and what is left to do. To run the app, start with the [README](../README.md).

The clinic service holds the booking rules, permissions, activity log and the tools shared by staff and the voice agent. The front-desk app is its web interface. Patients and appointments live behind one interface, `src/record-system.ts`. Today a synthetic system fills that role; CARLOS is meant to replace it once its technical proof passes.

## Where things are

| File | What it does |
|---|---|
| `src/record-system.ts` | The interface any record system must provide |
| `src/synthetic-record-system.ts` | Made-up stand-in for CARLOS |
| `src/tools.ts` | Every tool, and which roles may use it |
| `src/context.ts` | What every tool is given, and the check that the agent has identified its caller |
| `src/booking.ts` | Rules B1 to B5, booking, moving and cancelling |
| `src/clinic-store.ts` | Users, flags, notes, tags, callbacks and the activity log |
| `src/server.ts`, `src/auth.ts` | Web server, sessions and sign-in |
| `web/` | The six screens |

## Settings

Set these as environment variables before `npm start`. The defaults work on your own computer.

| Setting | Default | What it does |
|---|---|---|
| `PORT` | `4310` | Port the service listens on, on this computer only |
| `CLINIC_ORIGIN` | `http://localhost:<port>` | The exact address staff open. Must be https unless it is localhost |
| `CLINIC_DATA_DIR` | `data/` | Where the databases and keys are stored |
| `CLINIC_QUESTIONNAIRE_URL` | A placeholder | New-patient questionnaire link |
| `CLINIC_TRUST_PROXY` | Off | Set to `1` only behind a proxy that sets `X-Forwarded-For` itself |

## Adding CARLOS or TELUS

Implement `RecordSystem`, then run `test/record-system.contract.ts` against it. Passing that set, including the 50-attempt test, is the minimum for using it. Do not use CARLOS's `/schedule/add`: it does not check for conflicts.

## Voice agent

Send `POST /api/tools/<tool>` with `Authorization: Bearer <key>`, `X-Call-Id: <one value per phone call>` and a JSON body. The agent must call `find_patient` with full name, date of birth, and phone or health number before it can reach a patient, and that lasts 15 minutes on that call only. When a reply has `say`, or an error has `message`, it is safe to base the agent's wording on it. Never read out the status or error code itself: `blocked` and `message_only` tell the agent what to do, and repeating them would reveal that the patient is flagged. Use the wording in `say` or `message`.

Tools: `options`, `find_patient`, `register_patient`, `get_booking_status`, `find_slots`, `upcoming_appointments`, `book`, `reschedule`, `cancel`, `create_callback`.

## Choices the spec left open

- `upcoming_appointments` is an extra tool. Without it the agent cannot tell which appointment to move or cancel.
- B1, B2 and B4 can be overridden with a reason. B3 (tag) and B5 (fee stated) cannot; they only need to be filled in.
- B1 and B2 also apply when moving an appointment. A caller with an unpaid balance can still cancel by phone.
- A caller gets five identity guesses per call, and registering uses the same five. One call can leave five callbacks. Across all calls, 100 wrong guesses in an hour stop phone identification for an hour.
- The same birth date with the same phone or last name counts as a possible duplicate. Staff can confirm it's someone else. The agent can't.
- Someone the agent registers can hold one phone booking until staff mark them as checked.
- `patient_activity` (managers) and `sign_in_activity` (administrators) read the activity log. Neither has a screen.
- Registration needs an email and a 10-digit BC health number. Confirm with the clinic, because this stops visitors from other provinces.

## Not built yet

- Editing doctor schedules, adding users and editing tags. The permissions table in the spec covers all three.
- The connections to CARLOS and TELUS, and the voice agent itself, including its 9-1-1 wording.
- The Plus Jakarta Sans font file. Headings show in Arial where the font isn't installed.

## Before real data

Not done, and needed first: TLS in front of the service (set `CLINIC_TRUST_PROXY=1` if that proxy sets `X-Forwarded-For`), encrypted disks and backups, alerts on the service's "is paused" warnings (sign-in and phone identification), single sign-on or a managed way to add users, and an outside security review.

### Known limits

- **Sign-in can still be disrupted.** Five failures pause an account for one address, and 20 pause it everywhere, for 15 minutes each. Someone using many addresses can still keep an account paused. Open sessions aren't affected.
- **Phone registration can confirm a guess.** Someone who already knows a patient's health number, or their birth date with their exact last name or phone, can learn that the person is registered. Closing this means sending every phone registration to staff instead of answering straight away.
- **Phone identification can be paused on purpose.** Someone who calls often enough to make 100 wrong guesses in an hour stops it for other callers, who are then offered a callback.
- **One service process only.** Some limits and checks are kept in memory, so don't run two copies against the same data.
- **Slot searches are slow in the made-up record system.** A 31-day search can take up to half a second, and other requests wait.
