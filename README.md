# Pin Review

Review a Pinterest board in random batches, keep the pins worth studying, and turn them into a study sheet (PDF or PNG) with space for notes.

**Site:** https://haehnel-robin.github.io/pinterest-review/

How it works:

1. Paste a link to a public board (`https://pin.it/…` share links work), pick a batch size (default 50) and load it.
2. You get a random batch. Tap a picture to keep it; tap ⤢ to see it large (swipe left or right, and press "Keep" there too).
3. "Next batch →" draws new pins. Pins you've already seen don't come back until you've seen the whole board once. Kept pins never come back. Your progress is saved in your browser.
4. Under **Kept**:
   - **Study sheet:** creates a PDF or PNG with every kept picture scaled to fit and ruled space for notes underneath. You choose the paper size, how many pictures go on each page and how much note space each gets.
   - **Pinterest:** a link to each kept pin, plus (optional, see below) saving them to a new board and removing them from the original one.
   - **Clear kept pins:** empties the list when you're done with a batch.

"Include pins in board sections" is on by default. It also reads each section of the board; a picture that shows up both on the board and in a section is only counted once.

---

## Setup (one time, about 10 minutes)

A page on GitHub Pages can't read Pinterest by itself, because the browser blocks it. So a small helper runs as a free **Cloudflare Worker** (`worker/`). It loads boards and resolves `pin.it` links. The site is in `site/` and is published with GitHub Pages.

### 1. Turn on GitHub Pages

In this repo: *Settings → Pages → Build and deployment → Source: **GitHub Actions***. Then go to *Actions → "Deploy site to GitHub Pages" → Run workflow*, or push any change under `site/`. The site appears at the address above.

### 2. Deploy the Worker

**Option A, through GitHub (recommended, updates itself):**

1. Create a free account at https://dash.cloudflare.com and open **Workers & Pages** once, so that your `*.workers.dev` subdomain gets created.
2. Go to *My Profile → API Tokens → Create Token* and pick the template **"Edit Cloudflare Workers"**. Create the token and copy it.
3. Copy your **Account ID**. It's shown on the Workers & Pages overview page, in the right-hand column.
4. In this GitHub repo, go to *Settings → Secrets and variables → Actions* and add two **secrets**:
   - `CLOUDFLARE_API_TOKEN` with the token from step 2
   - `CLOUDFLARE_ACCOUNT_ID` with the ID from step 3
5. Go to *Actions → "Deploy Worker to Cloudflare" → Run workflow*. When it finishes, its log shows the Worker's address, for example `https://pinterest-review.<you>.workers.dev`.

**Option B, by hand in the Cloudflare dashboard:**
*Workers & Pages → Create → Start with Hello World → Deploy → Edit code.* Replace everything with the contents of [`worker/src/index.js`](worker/src/index.js), then click Deploy. Under *Settings → Variables*, add `ALLOWED_ORIGINS` = `https://haehnel-robin.github.io`.

### 3. Tell the site where the Worker is

Do one of these:
- In the site, open ⚙ Settings and paste the Worker URL. This is stored in that browser only.
- **Or**, in the repo, go to *Settings → Secrets and variables → Actions → **Variables*** and add `WORKER_URL` = the Worker URL. Then re-run *Actions → "Deploy site to GitHub Pages"*. After that, every browser has it built in.

If you just want to look around, the start page also has a **demo board**, which needs no Worker.

---

## Pinterest API (optional): "Save to a new board" and "remove from original"

Pinterest only allows writing to boards through its official API, which requires an approved developer app:

1. You need a Pinterest **business** account (you can switch a personal account for free). Then create an app at https://developers.pinterest.com/apps/.
2. Add this **redirect URI** to the app: `https://pinterest-review.<you>.workers.dev/oauth/callback`
3. Add the app ID and secret as repo **secrets** `PINTEREST_CLIENT_ID` and `PINTEREST_CLIENT_SECRET`, then re-run "Deploy Worker to Cloudflare".
4. A **Connect Pinterest** button then appears under Kept.

⚠️ New apps start with **Trial access**. With it, boards and pins created through the API are "sandbox" items that only you can see, and Pinterest may refuse writes completely. Real saving needs **Standard access**. You apply for it from the app page, and Pinterest asks for a short screen recording of the app's login and main actions; this site works for that recording. (To try things in the sandbox first, set `PINTEREST_API_BASE = "https://api-sandbox.pinterest.com/v5"` in `worker/wrangler.toml`.)

Without API access you can still open each kept pin from the list under Kept and save it by hand.

Notes:
- Removing pins only works for boards in the connected account. A pin is deleted from the original board only after it was saved to the new board successfully.
- Public board data doesn't include Pinterest's numeric pin IDs, so the site matches kept pins to your board's pins through the API using the image fingerprint (the hash in the image URL).

---

## How reading boards works and what can break

The Worker uses the same internal endpoints as the Pinterest website (`BoardResource`, `BoardFeedResource`, `BoardSectionsResource`, `BoardSectionPinsResource`). That needs no API key, but it's unofficial and Pinterest can change it. All parsing is in `worker/src/index.js`.

`.github/workflows/worker-check.yml` runs the Worker code against a real board on every push to `worker/`. You can also start it by hand under *Actions → Worker check → Run workflow* with any board link. That's the quickest way to see whether Pinterest changed something.

The board's pin list is fetched once and stored in your browser (IndexedDB). After that, drawing new batches makes no requests to Pinterest. Use ⚙ → "Reload pins from Pinterest" after you add new pins to the board.

## Development

```bash
node --test worker/test/unit.test.mjs                 # Worker unit tests (mocked Pinterest)
node worker/test/live-check.mjs https://pin.it/…      # real Pinterest (needs internet access)
python3 test/ui.test.py                               # UI test: Playwright + Chrome, mocked Worker
cd site && python3 -m http.server 8000                # local site; use "demo" or a Worker URL in Settings
```

jsPDF (MIT) is included in `site/vendor/`.
