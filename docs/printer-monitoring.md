# Local printer monitoring

In **Queue → Active work**, operators with at least one named printer can
expand **Printer status and filament**. Reports alone never change printer availability, material choices,
request status, print attempts or queue order. There is no discovery, cloud
login, command topic, snapshot request or printer control.

**Queue → Workshop status** (`/workshop`) is a read-only display for a signed-in
operator. It shows report freshness, progress and AMS slots without print controls.
It is not a public kiosk or a separate permission level. Do not leave an
operator session unattended on a shared device.

Monitoring is **off by default**. Only the API process reads configuration.
`GET /api/printer-status` is operator-only and not cacheable. It returns
`{ "printers": [] }` when disabled. When enabled, observations are keyed by
`printerId`; the UI uses the existing name even after a rename. The API does
not return addresses, serial numbers, codes, filenames or raw reports.

## Save loaded colors or remove a printer

Open **Settings → Printers → Import from AMS** on a connected printer, or
choose **Settings → Materials & colors → Import from AMS** and select a printer.
Select the colors to save. Edit the suggested names if needed: the printer
reports RGB values, not the manufacturer's color names. Mark individual
colors **Available for requests** or choose **Offer all selected colors**.
Otherwise, only operators see them. Saved, offered and currently loaded are
separate: a disconnected printer cannot confirm which colors are loaded.
Importing does not keep swatches in sync
with later spool changes.

Repeated material/RGB pairs, existing swatches and incomplete readings are
skipped. `POST /api/printers/:id/swatches` checks `expectedRevision` and all
selected slots against the latest report before saving them together. If a
spool or setting changed, review the new readings before retrying.

To remove a printer, open **Edit printer → Delete printer** and confirm.
Unassign queued jobs and finish or fail active attempts first. Remove any
monitoring entry and restart the API (unset `BAMBU_CONFIG_FILE` if it was
the only entry). `DELETE /api/printers/:id` requires `expectedRevision`.
Past attempts keep their printer names. Retrying after deletion leaves the
job unassigned. Neither action sends commands to the printer.

## Match a Studio job to an attempt

1. Check the assigned printer. Approval assigns the only printer marked
   **Available for jobs**, even if others are monitored. For an unassigned
   job, use **Assign to** or select a printer and save the assignment.
   Choose the request as next and **Mark printing**
   in Print Pantry. This starts manual tracking, not the physical printer.
2. In **Printer status and filament**, check the printer and linked request.
   **Copy job name** and paste it unchanged as the Bambu Studio job name
   before sending the job yourself. If clipboard access is blocked, select
   the displayed name instead. A retry always needs a new name.
3. **Matched this attempt** means the assigned printer reported that exact
   name, a recognized state (`RUNNING`, `PAUSE`, `FINISH` or `FAILED`) and
   an integer percentage from 0 to 100 together in one fresh push. Otherwise
   job details describe the printer only. Verify the result yourself and
   record completion or failure manually, even at 100%.

The reference is `PP-` followed by the attempt UUID without hyphens, in
lowercase hexadecimal. It identifies the attempt, not a file or a credential.
Only `subtask_name` is compared. Truncation, added extensions, project names,
partial job updates and duplicate references across printers cannot establish
a match. Filament updates do not renew one. The API checks the active request
and assignment on each poll; `activeAttempt` is null without an assignment,
and `matchRemainingMs` is null without a match. No observed names are stored
in the database. If firmware omits or rewrites the name, continue manually.

## Configure only after verifying hardware compatibility

1. Create each named printer in **Settings → Printers**. Find its `id` in
   the signed-in operator's `GET /api/print-settings` response. An unavailable
   printer can still be monitored. Assign each ID to only one device.
2. Obtain the appropriate trusted CA certificate from an independently
   authenticated source. Confirm the printer already supports local report
   subscriptions with a valid certificate for its serial. Do not bypass TLS
   verification, enable weaker security modes or expose a broker publicly.
   If these conditions are not met, leave monitoring off.
3. Outside the checkout, web root and library, create a private regular JSON
   file owned by the API user (mode `0400` or `0600`, not a symlink). Protect
   the parent directory. The PEM CA file must also be a regular file, not a
   symlink, and not writable by group or others. Both files are limited to
   64 KiB each. Mount them read-only into **only**
   the API container. Set `BAMBU_CONFIG_FILE` to its absolute in-container
   path, for example `/run/secrets/printers.json`. The default Compose files
   do not mount or enable it. Do not put codes in environment variables,
   command arguments, logs or version control. Leave MQTT packet debugging off.

   Example with fictitious values (replace the placeholders):

   ```json
   [
     {
       "printerId": "00000000-0000-4000-8000-000000000001",
       "host": "192.168.10.20",
       "serial": "00MTEST12345678",
       "accessCode": "REPLACE1",
       "caFile": "/run/secrets/printer-ca.pem"
     }
   ]
   ```

4. Restart the API to apply changes or rotate credentials. Unset
   `BAMBU_CONFIG_FILE` and restart to disable it. Invalid configuration,
   duplicate hosts/IDs/serials, unreadable files and unknown IDs disable
   monitoring for the whole list (503); manual controls remain available.
   Check the file format, permissions and IDs locally rather than posting
   configuration or raw reports in a bug report.

## Reading the observations

MQTT.js connects directly to each configured private IPv4 address (loopback
is also allowed for simulation) on TCP 8883, with TLS 1.2 or newer, the
specified CA and the 15-character uppercase alphanumeric serial as the TLS
server name. The expected username is `bblp` and the access code is eight
alphanumeric characters. The only subscription is `device/<serial>/report`
at QoS 0. A LAN access code may confer more privileges than this listener
uses; treat it as a sensitive credential. Authentication refusal may require
correcting configuration and restarting. Transport disconnects retry after
15 seconds. A new subscription discards the old snapshot.

The open panel refreshes from the API every 15 seconds. **Waiting** means
subscribed without a usable report. Some firmware may not emit a full
snapshot passively. **Disconnected** and **stale** do not mean idle.
Non-retained `print.push_status` observations expire independently after
two minutes of silence, measured at the server. Job state and `mc_percent`
are observations only, not proof of a specific request or completion.

The classic X1 Carbon mapping assumes up to four four-slot AMS units,
zero-based `ams[].id` and `tray[].id`, and hexadecimal `ams_exist_bits`,
`tray_exist_bits` and `tray_reading_bits` (bit `4 * unit + slot`). Labels
start at one. Only the presence mask establishes loaded or empty; a missing
tray or missing material does not establish an empty slot. Scanning hides
previous spool details. Colors use the RGB portion of `tray_color`; `remain`
is an estimated percentage, not grams. Zero is distinct from unknown.
External `vt_tray` material and color can be manual hints, not evidence of a
mounted spool or remaining amount.

**Hardware unverified:** certificate naming and trust chain, LAN access
policy, Studio job-name mapping, report cadence, identifiers, masks, RFID scans, estimates and
external spool behavior vary by firmware. No physical device is required
for tests. With the isolated `TEST_DATABASE_URL` described in the README,
Node 24, OpenSSL 3 and loopback port 8883 free, run from `apps/api` after
building shared packages:

```sh
../../node_modules/.bin/vitest run src/bambu-reports.test.ts src/printer-status.integration.test.ts --no-file-parallelism
```

The test broker uses temporary credentials and certificates, checks the
actual MQTT packets, and disconnects the listener. The repository's
synthetic browser suite exercises the disabled endpoint and simulated
observations on desktop and narrow screens.
