# WhatsApp Desk

A small app that runs **on your own computer** and links to your WhatsApp Business number, the same way WhatsApp Web does. It does two things:

1. **Export group contacts**: pick one or more WhatsApp groups and download all members (phone, name, admin, which groups) as a CSV you can open in Excel or Google Sheets.
2. **Send personalised messages**: upload a CSV of contacts, write one message with `{name}` / `{project}` style placeholders, optionally attach a brochure (image/PDF/video), and it sends them one by one at a safe pace.

## Setup (one time, about 5 minutes)

1. Install **Node.js** (LTS) from https://nodejs.org.
2. Download this `whatsapp-tool` folder.
3. Double-click **`Start (Windows).bat`** or **`Start (Mac).command`**.
   The first run installs dependencies. After that, your browser opens at http://localhost:3030.
   *(Terminal alternative: `npm install` then `npm start`.)*
4. On your phone, open **WhatsApp Business → Settings → Linked devices → Link a device** and scan the QR code on screen.

Your login is remembered in the `.wwebjs_auth` folder, so you only scan once. Keep that folder private, because it is your WhatsApp session.

## Sending messages

- Your CSV needs a column called `phone` (or `mobile`/`number`). Any other columns (`name`, `project`, `budget`…) can be used in the message as `{column_name}`. `{first_name}` is worked out from `name` automatically.
- 10-digit numbers get `+91` added. To change that, start with `DEFAULT_COUNTRY_CODE=971 npm start`.
- Click **Preview run** first. It shows every message in the Activity tab without sending anything.
- Numbers that aren't on WhatsApp, duplicates and opted-out numbers are skipped.
- Every send is logged to `data/sent-log.csv` (downloadable from the Activity tab).

### Staying safe from bans (please read)

This uses an unofficial WhatsApp Web connection, not Meta's paid Business API. WhatsApp actively bans numbers that send bulk messages to people who didn't ask for them. Its spam detection reacts to people blocking or reporting you, not just to volume. Built-in guard rails:

| Guard rail | Default |
|---|---|
| Random gap between messages | 30–90 seconds |
| Daily limit | 50 messages |
| Replies of **STOP / UNSUBSCRIBE** | Added to opt-out list automatically, never messaged again |
| Duplicate numbers | Skipped |

Recommendations:
- Only message people who already know you (enquiries, site-visit leads, past clients). **Do not cold-message everyone exported from a group.** That is the fastest way to get the number banned.
- On a new or rarely used number, start at 20–30 a day and increase slowly.
- Vary your messages and keep the "Reply STOP" line.
- Consider using a secondary number rather than your main business line.

For real volume (thousands a day, broadcast templates, green tick), the right tool is the official **WhatsApp Business Platform (Cloud API)** through Meta or a BSP such as Interakt, AiSensy or WATI. Note that the official API **cannot** read group members.

## Exporting group contacts

- You must be a member of the group.
- Since 2025, WhatsApp hides members' phone numbers in some groups (especially communities and large groups) for privacy. The tool tries to resolve them; where WhatsApp won't reveal a number, the row is kept with the name and a note.
- Contacts appearing in several groups are merged into one row.

## Files

| Path | What it is |
|---|---|
| `server.js` | Local server + WhatsApp connection |
| `public/index.html` | The web interface |
| `data/optout.json` | Opt-out list |
| `data/sent-log.csv` | Log of every message sent/skipped/failed |
