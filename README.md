# CallYeah Clinic

A front-desk app for a medical clinic. Staff can find and register patients, book, move and cancel appointments, and handle callbacks. It also has an API that a phone voice agent can use to do the same for callers.

> **This is for testing only.** It is a prototype with made-up patients, not an EMR and not the final product. Do not enter real patient information or use it in a clinic.

The finished product will use the existing screens of [CARLOS](https://github.com/carlos-emr/carlos), an open-source Canadian EMR, with the CallYeah brand. The booking rules, voice agent tools and tests here are meant to carry over. The screens here are temporary.

## Run it on your computer

### 1. Install Node.js

You need Node.js 24 or newer from [nodejs.org](https://nodejs.org). To check what you have:

```bash
node --version
```

### 2. Download the project and open its folder

```bash
git clone git@github.com:george-song-procogia/callyeah-clinic-repo.git
cd callyeah-clinic-repo
```

Run every command below from inside this folder.

### 3. Create the made-up clinic

```bash
npm run seed
```

You only do this once. It makes a `data` folder with sample patients and new sign-in details that exist only on your computer.

### 4. Start the app

```bash
npm start
```

Leave this window open. Then go to **http://localhost:4310** in your browser.

### 5. Sign in

1. **Username:** `moa` (medical office assistant, the front-desk role).
2. **Password:** open `data/dev-credentials.json` and copy the password listed under `moa`.
3. **One-time code:** open a second terminal window in the same folder and run:

   ```bash
   npm run code moa
   ```

Get the code last. It changes every 30 seconds and works only once.

You can also sign in as `manager`, `doctor` or `administrator`. Use that name in the code command too.

### Stop it

Press **Ctrl + C** in the window where the app is running.

## If something goes wrong

| What you see | What to do |
|---|---|
| `Could not read package.json` | You're in the wrong folder. `cd` into `callyeah-clinic-repo` and try again. |
| `Those details did not work` | Get a new code and try again. After five failed tries, wait 15 minutes. |
| `EADDRINUSE` | The app is already running, or something else is using port 4310. Stop it first. |
| The browser can't connect | Check that `npm start` is still running. |
| The schedule is empty | Sample bookings cover only the first few weekdays after setup. Start over, as below. |

**Start over:** stop the app, delete the `data` folder, then repeat steps 3 to 5. This erases everything you entered.

## Check the code

```bash
npm ci
npm run typecheck
npm test
npm audit
```

`npm ci` downloads the two tools used for type checking. The app itself uses no outside packages.

## Keep it safe

- Never share or commit the `data` folder. Git already ignores it.
- The app accepts connections only from your own computer.
- It is **not ready for real patients**. See [what is needed first](docs/developer-guide.md#before-real-data).

## More detail

The [developer guide](docs/developer-guide.md) covers the code layout, settings, voice agent API, booking choices and what isn't built yet.
