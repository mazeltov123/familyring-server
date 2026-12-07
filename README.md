# FamilyRing – phone + PC on the same data

Your data now lives on the server, and every device that opens `https://YOUR-SERVER/app`
shows the same contacts, groups, audio library, schedules, history, etc.

## 1. Update the server (Railway), once
1. Replace `server.js` with the new one and add the `public/` folder (it contains `index.html`,
   which is your `family-caller.html`, plus the app icons). Keep your existing `package.json`
   (same dependencies: express, cors, dotenv).
2. In Railway add a **Volume** and mount it at `/data`. (Without it, data is lost on every redeploy.)
3. In Railway → Variables add `APP_TOKEN` = a long secret code you invent. Keep your existing
   `TELNYX_*`, `SERVER_URL`, `BROADCAST_PIN`.
4. Deploy. Check `https://YOUR-SERVER/` shows the status JSON.

## 2. Move your existing PC data to the server, once
1. Start your PC as usual (`START-FamilyRing.bat`, open http://localhost:8181/family-caller.html).
   Use `family-caller.html` from this package so the button exists.
2. Click **☁️ Sync to Cloud** → enter the server URL and your access code →
   **⬆ Upload all data from this device**.

## 3. Use it on Android
1. Chrome → `https://YOUR-SERVER/app` → enter the access code (asked once).
2. Chrome menu ⋮ → **Add to Home screen / Install app**. It now opens like a normal app.
3. Enter your Telnyx SIP username/password once on the phone (tick *Remember me*).
   Credentials are deliberately NOT synced to the server.
4. Allow the microphone when asked.

From now on use `/app` on the PC too; the .bat launcher isn't needed.
Changes made on one device appear on the others within ~45 s or when you reopen the app
(it never refreshes in the middle of a call).

## Good to know
- Broadcasts, SMS, task reminders and the call-in menu run on the server, so they work with the phone closed.
- Receiving/placing calls inside the app (WebRTC) only works while the app is open on screen; Android can't ring a closed web app.
- If two devices edit the same thing at the same moment, the last save wins.

## Fixes included in server.js
- Data was stored in `/tmp` (wiped on redeploy) → now `DATA_DIR`/volume.
- Task reminders, broadcast history, call log and voicemails weren't restored after a restart → now persisted.
- `/api/sync/ivr` crashed on a typo (`greedingId`) → fixed.
- All `/api` routes now require `APP_TOKEN` (Telnyx webhooks and audio files stay public).
