# HANDOFF: The Dive karaoke app + website

Start here if you are a new AI session picking this up. Update this file in the same commit as every change.

## How Steve works
- Owner of The Dive on 495 (McAllen, TX). Karaoke ~30 nights a month; the app is LIVE every night. Test before shipping, never break a live night.
- Messages are short, often voice-typed from his phone mid-night. Reply terse, with the reason. Wrapped cards, not sideways tables. Values to copy go in their own copy box.
- End every karaoke reply with: open to-dos, The Dive links (singer app, website, menu admin, owner list, bar owner) with the PINs he uses, and the KJ Total Package App links (suspended, code on GitHub).
- Summary numbers/tiles should drill down to the detail behind them, with a back button.
- Never put PINs, keys or secrets in this repo.

## The app
- Node/Express `server.js`, Postgres via `DATABASE_URL` (in-memory when unset). Settings are a key/value store (`db.getSetting/setSetting`).
- Four apps with a switcher: `/site` Website, `/` Singer app, `/owner` Owner app (owner.html: tabs Tonight=/watch, Money=/bar, Analytics=/stats, Singers=/history, Karaoke & DJs=/kj, Website=/menu-admin, Ads banner=/ads, Team & PINs=/owner/team, Settings=/setup, Links=/owner/links), `/manager` Store Manager app (manager.html: Karaoke=/kj, Website menu, Ads banner=/ads, TV). The shells load the existing pages in an iframe and hand them the PIN through sessionStorage. Staff phones get Owner/Manager switch buttons (localStorage `dive_role`); guests never see them.
- Pages: `/` singer app (index.html), `/kj` DJ page, `/owner/links` old owner list (staff.html), `/bar` bar owner, `/watch` live view, `/stats` analytics, `/history`, `/wall`, `/tv`, `/site` public website (site.html), `/menu-admin` (menuadmin.html).
- Identity is the PHONE: each signup row has `device` (raw device id, or `c<uid>` for a signed-in customer). Likes, posts, wall, duets hang off the signup row. Singer # = settings `singernum:<key>` / `singerby:<num>`.
- `update.js` auto-reloads phones on new builds. `install.js` = Add-to-Home-Screen guide.

## Ship
- Repo WSS5480/Karaoke (local folder tesla-my-tesla). Push `main` and `main:multi-bar`.
- Render service the-dive-karaoke (srv-dauurac1nsns73fqnmcg, workspace Karaoke, now Hobby plan; server + DB are paid, never downgrade). Deploy: trigger a deploy after pushing.
- Local test: `PORT=4012 node server.js` (in-memory; `KJ_PIN=1111 GEOFENCE=off` for scripted tests), Playwright via `NODE_PATH=$(npm root -g)`. Kill with `fuser -k 4012/tcp`.

## Change log (newest first)
- 2026-12-21 Independent review fixes (reviewer agent on a copy; every finding re-verified before fixing):
  - Band line on a first-time phone: band card has its own name box (#bandName) when #name is empty; after accepting Terms from the band line it now finishes the BAND sign-up (pendingBand) instead of submitting the hidden DJ form.
  - Wrong-PIN lockouts keyed by tryKey(req) = CF-Connecting-IP (Cloudflare sets it; phones can't fake it) instead of req.ip (trust proxy true = spoofable left-most X-Forwarded-For). Empty PINs no longer count as wrong tries.
  - Undo new night: a second Start-a-new-night no longer wipes the undo snapshot; undo skips anyone who signed up again since (no double listing); never two 'up'.
  - Band push ids include the bar date (band ids restart nightly; alerts were deduped forever).
  - Band page: a DJ login works only while they're tonight's signed-in DJ with own PIN + terms.
  - Owner/Manager shells unload a tab left 3+ min ago (pages don't pause polling when hidden).
  - KJ/band page turn-off confirm shows how many are waiting for the band. Band times normalized to 12-hour (to12). Removed duplicate moneyOff key. scroll-margin-top on singer cards.
  - Not changed (by decision): /api/queue without ?g=1 is unmasked on purpose (TV/website show the full line); band logins have no change-PIN flow on the band page yet.
- 2026-12-21 Render auto-deploy (checksPass) silently stopped after Dec 5; deployed by hand. Until Steve switches Auto-Deploy to On Commit, trigger deploys manually and confirm with list_deploys.
- 2026-12-21 BUG FIX: /api/queue had two `band` keys (KJ Pause-for-band boolean + band-karaoke object added with band night); the object won, so singer app, TV and website showed "Paused for the band"/"Band break"/"Live band" all the time. Band-karaoke object is now `bandKaraoke` (index.html paintBand reads it); `band` is only the KJ pause again. Rule: never reuse a response key name.
- 2026-12-21 Singer line: ❤️ and Lyrics buttons moved to their own row under the name (#queue li .acts), so the on-stage row and your own row no longer squeeze the name/song to a few letters wide.
- 2026-12-05 Undo for Start a new night: /api/kj-newnight saves the cleared rows (id + status) in setting newnight_undo; KJ page shows "New night started at X (n cleared). Tapped by accident? ↩ Undo" for 6 hours; POST /api/kj-newnight-undo un-archives exactly those rows (an old 'up' comes back as queued if someone is already up), audited. The 4 AM shutdown clears the undo.
- 2026-12-05 Owner/Manager tabs: one iframe per tab, created on first tap and kept loaded (hidden when not active), so going back to a tab is instant (~60ms vs a full page reload each tap); a "Loading…" bar shows right away on a tab's first open. Note: Settings tab (/setup) redirects to /kj for The Dive (pre-existing).
- 2026-12-04 Band card: the slider is gone. Off = one button "🎸 Turn on band karaoke" and nothing else; On = "Band karaoke is ON" + small "Turn off band" (two taps) + summary / Edit band / Add singer / Band line. Band page (KJ logins) uses the same button; edit fields hide when off.
- 2026-12-03 Band card consolidated: once the band is set, the KJ card shows a one-line summary (name · times) with ✏️ Edit band and ➕ Add singer (inline add, song list autocomplete, artist fills in) plus 🎸 Band line & songs; the editor opens only on Edit or when nothing is set. Band page collapses the KJ editor the same way. KJ state includes bandNight.songList.
- 2026-12-03 Band page "➕ Add a singer" (KJ logins and the band): name + song (pick from the band's list or type any) + artist; POST /api/band/add, row device `kjband-<id>` (no phone, no alerts).
- 2026-12-03 True band editor for the KJ: start/end are time pickers (4 PM–3 AM, every 30 min) on the KJ card and on the band page; KJ logins on /band get the switch + name + times (POST /api/band/night now allowed for KJ logins, still 403 for Band logins). Unsaved edits survive the auto-refresh (bnDirty / nightDirty).
- 2026-12-03 KJ can run the band side too: KJ card button "🎸 Band line & songs" opens /band with the same PIN (sessionStorage band_pin); bandAuth now admits every KJ-page login (DJ, manager, house, owner) besides Band logins. New row action "✏️ Edit" (POST /api/band/:id/edit {name,song,artist}, any song) for KJ and band. Band page shows "← KJ page" for KJ logins. Turning band night on/off stays KJ-page only.
- 2026-12-03 Singer app on band nights now matches the approved mockup: purple "Live band karaoke tonight" banner, "Who are you singing with?" with side-by-side The DJ / The band cards (count + wait, or "✓ You're #N"), then only the chosen line's sign-up; DJ submit reads "🎤 Sign up with the DJ". Order: choice → DJ song → band song → Up next. /api/queue adds djWait {n,min}. Tested as singer Roldog in both lines.
- 2026-12-03 Band night name + times: KJ card shows the boxes all the time (set or change any time, on or off; Save updates singers within seconds). Last saved name/times are remembered (setting `bandlast`) and fill in on the next band night, so a regular band only needs the switch.
- 2026-12-01 KJ page "Last song ends" clock is no longer a floating box (it covered the band switch on the Owner view): it's a slim row inside the pinned top bars. Overlap sweep of /, /site, /band, /kj and every Owner/Manager tab at phone + desktop: no fixed element covers controls (website bottom bar keeps page padding incl. safe area).
- 2026-12-01 Only the KJ page turns band karaoke on/off and sets the band name + times (KJ card "🎸 Band karaoke tonight", POST /api/kj/bandnight). The band page shows ON/OFF read-only; /api/band/night returns 403.
- 2026-12-01 Band karaoke (second line, purple): Band login type (Team & PINs → Band) opens only /band (band.html): turn on "Band karaoke tonight" (setting bandnight:<date> {on,name,start,end}), run the band line (Next / Sing now / Move to end / Remove; pushes "You're up/next with the band"), keep the band's song list (setting bandsongs; scan a photo via Claude = needs ANTHROPIC_API_KEY, or type/paste; Save replaces, kept across nights). Band line lives in setting bandq:<date> (NOT the signups table, so the DJ line logic is untouched). Singer app: purple "Sing with <band>" card (pick from the band's list only), its own ticket/Change/Cancel; DJ form/My song get a green "WITH THE DJ" tag on band nights. One song per line per phone; /api/queue returns `band` (top 3 + own). Band PINs get 403 on the KJ page. Shared geofence check atBarProblem(). Not yet: band songs in history/analytics, TV/website band line.
- 2026-12-01 One-time read-only boot audit ("AUDIT" lines in Render logs) for Steve's report that "Hey, Good Lookin'" is in his history but he never sang it. db.auditRows = SELECT-only helper. Remove once answered.
- 2026-11-21 Auto-update (update.js) can't chain reloads: pages inside the Owner/Manager app frames never reload themselves (they tell the outer app via top.__diveSawBuild), typing inside a frame counts as typing, and a phone reloads automatically at most once per 5 minutes (localStorage `dive_autoreload_at`). Steve saw the Owner app and website reload ~3 times on open after a deploy.
- 2026-11-21 Website (/site) smoother on open: Google fonts use display=optional (no heading font swap jump mid-open), no backdrop blur on the sticky nav and phone bottom bar (solid colors), floating logo starts moving after 1.5s on its own layer, anything already on screen at open shows without fade, Up next keeps room for 3 rows while loading and shows 3 (matches the singer app).
- 2026-11-20 Paid "Lock your spot" move-ups are off again. Bug: setMoney(on) (turning tips back on from Bar Owner / Tonight) also set `bump` on, so move-ups came back. Now tips back on leaves `bump` alone; move-ups only come back from their own switch (Bar Owner → Lock your spot). One-time boot fix `fix:bump_off_20261120` set `bump` off.
- 2026-11-19 Singer app: the floating "My time to sing" clock (#myClk) is off (paintMyClock returns early). The singer's card still shows their # and how many are ahead; the time to sing isn't shown anywhere now (it was moved off the card earlier).
- 2026-11-18 Ads banner (daily promos, /ads) is managers-and-above only: "Ads banner" tab in the Owner and Manager apps; Daily ads link removed from the KJ page; /api/kj/promos* return 403 to DJs. Inside the app tabs the ads page hides its ← Queue link, and install.js never shows the install bar in a frame.
- 2026-11-18 Duet partners see the duet: /api/queue finds a row where this phone is the duet partner (duetIds + duetPartner). Partner with no song of their own gets it as `mine` with partner:true, by:<who signed up> ("Mags added you to sing with them"), no edit/cancel/move-up, sign-up form still open. Partner with their own song gets `myDuet` ("Also in line: duet with Mags at #2"). The row stays locked to the phone that signed it up (mysong/cancel/bump use byDevice). Being someone's partner never blocks your own sign-up.
- 2026-11-18 KJ page "Edit song / duet": third prompt "Singing with?" takes a name (just shown on the line) or a 6-digit singer # (links the duet, song in both lists); blank = solo. POST /api/kj/:id/song takes `with`. Singer app button renamed "Change song / add duet".
- 2026-11-18 Developer PIN: Steve's PIN from Render (DEV_PIN, else STAFF_LIST_PIN) always passes the owner check at The Dive (isDevPin in pinIs("list") and whoIs, signs in as "Developer"), even after the owner PIN is changed in Team & PINs. Nobody can set a house/bar/owner/DJ PIN equal to it.
- 2026-11-18 Singer app asks about phone alerts every time it opens (and after 10+ min away) for anyone without alerts on, even if they said no before (#pushAsk modal): Turn on (asks the phone), blocked → how to unblock in settings, iPhone in browser → Add to Home Screen guide.
- 2026-11-18 Singer app pinned bars: shout-out, band pause and the ad now pin as one `.topbars` block (they overlapped before); Now singing sticks under it (--tbh), and the My time to sing clock is placed under whatever is pinned.
- 2026-11-18 The Dive's House PIN is now a store manager login (whoIs returns role manager, house:true, admin:false): karaoke + website menu, no money/analytics/logins. Owner powers come from the owner PIN (list PIN). House PIN is changed by the owner in Team & PINs (its own "Change my PIN" is hidden). Other bars: house = account PIN, still full control.
- 2026-11-18 Singer app line: only the singer up and #1-3, nothing else (not even the phone's own song when it's #4+; its spot and time show in the My song card).
- 2026-11-18 KJ page: the pinned Shout-outs bar and Pause-for-band bar overlapped (band bar was pinned at a fixed 52px under a taller shout bar). Both now sit in one sticky `.topbars` wrapper; the floating "Last song ends" clock is placed just under it by JS.
- 2026-11-18 Owner app "Team & PINs" tab (/owner/team, team.html): add store managers/DJs with a starting PIN, change a login's PIN, make manager/DJ (new POST /api/kj/hosts/role), turn off, remove; change the Owner PIN (POST /api/owner/pin, needs current; hashed `list_pin` wins over STAFF_LIST_PIN), House PIN (/api/kj/my-pin) and Bar Owner PIN (/api/bar/pin). Fixed GET /api/kj/hosts returning managers as "dj". Owner sets PINs himself; never type his PINs into Render or code.
- 2026-11-18 Singers can add, change or drop a duet partner when they edit their song ("Change my song" now shows "Singing with someone?" with the same picker as sign-up). POST /api/mysong takes `with` (partner's singer #, "" = solo); renames the row "Name & Partner" and moves the duet link. `mine.withNum` pre-fills the box.
- 2026-11-18 Back to 3 (Steve): LOCK_TOP = 3. Locked top = singer on stage + #1-3 (remove only); singer app shows only the singer up, #1-3 and the phone's own song when the mask switch is on; DJs lock #4 and later. Supersedes the "5" numbers in the entries below.
- 2026-11-18 Hide the line after #5 from singers: setting `mask_line` (on unless turned off). Singer app (/api/queue?g=1) gets #1-5 and the phone's own song; everyone else after #5 comes back as {masked:true} and shows as "N more singers in line". KJ page, staff views, TV, site keep the full line. Switch "Singers see top 5 only / whole line" on the KJ page, managers and above only (POST /api/kj-mask, DJ gets 403). (A short-lived change that stopped DJs locking was reverted: DJs still lock #6 and later.)
- 2026-11-18 Locks are staff-only: the singer app's line shows no 🔒 at all (Steve: "only on KJ and above views"). KJ page and owner Tonight (/watch) show 🔒 on #1-5 and paid spots. Move-up rules text says the highest you can buy is #6.
- 2026-11-18 Locked top raised from 3 to 5 (LOCK_TOP = 5 in server.js and kj.html): singer on stage + #1-5 are remove-only; moves, move-ups and adds land at #6 or later.
- 2026-11-18 Locked top: the singer on stage and the next 3 (LOCK_TOP in server.js and kj.html) can't be moved by anyone. DJ can only Remove them. Move-ups, DJ moves, ↑↓, Add-with-spot and Put back land at #4 or later; Sing now only works on #1 when nobody is up.
- 2026-11-16 Singers can change their own name: "Change my name" under the name on the singer app (POST /api/me/name). Name changes on the phone and all its past songs; history, singer #, likes, posts stay with the phone. Limits: 3 changes a day; not to a name another phone has in line. Logged in `namefix:log`, so the DJ can Undo from Fix a singer's name.
- 2026-11-14 KJ page: "Copy song" button on every waiting singer and "📋 Copy song" on the singer up now. Copies "Song Artist" for pasting into the karaoke software's search.
- 2026-11-13 Four-app cleanup: Owner app (/owner, owner PIN) and Store Manager app (/manager) with tabs; switcher bar. New login type "Store manager" (owner adds it on the KJ page next to DJs): runs karaoke and the website menu, sees no money, analytics or logins. /api/kj/whoami added.
- 2026-11-13 Fix a singer's name (KJ page card): rename a phone everywhere, or move ticked songs to another singer # (likes/posts move with songs; tips don't). Two-tap confirm, logged in setting `namefix:log`, one-tap Undo. Singer app: "Wrong name? Ask the DJ."
- 2026-11-09 Logo never cropped; "(must be at The Dive)" on website sign-up buttons; likes limit 150/min with no pop-up; "Add to my phone" button; link previews use og.png; menu admin with AI menu reading (needs ANTHROPIC_API_KEY in Render).
- 2026-11-08 Public website at /site wired to live karaoke data; "Menu, hours & more" button on singer app.

## Decisions
- 2026-12-01 Only the KJ controls band karaoke for the night; the band runs its line and song list. Reason: Steve.
- 2026-12-01 Band karaoke runs from a Band login (the band leader's phone); the band's song list is scanned or typed, saved, and can be changed or rescanned any night. Singers can be in both lines (one song each). Reason: Steve.
- 2026-11-20 Singers can't pay to move up / lock their spot (paid move-ups off). Turning tips on must never turn move-ups on. Reason: Steve said "we stopped that".
- 2026-11-19 No floating time banner on the singer app. Reason: Steve asked.
- 2026-11-18 Only managers and above set the ads banner; DJs can't. Reason: Steve asked.
- 2026-11-18 A singer can be on the list twice: their own song plus a duet someone else signed up. The duet belongs to the phone that signed it up; the partner only sees it. Reason: Steve asked.
- 2026-11-18 Steve's developer PIN must keep working everywhere; the bar's owner PIN can change separately. Reason: Steve asked.
- 2026-11-18 House PIN = store manager at The Dive. Reason: Steve said "House is manager."
- 2026-11-18 Singers see only the singer up, #1-3 and their own spot; the switch is manager-and-above only. DJs can lock #4 and later. Reason: Steve asked.
- 2026-11-18 Lock icons never show in the singer app's line; only on the KJ page and owner/manager views. Reason: Steve asked.
- 2026-11-13 Store managers see no money (tips, move-ups) and no all-time analytics; only the owner does. Owner/Manager buttons show only on staff phones.
- 2026-11-16 (replaces 2026-11-13) Singers may change their own name; it stays locked to their phone. Reason: Steve asked. Guards: 3 a day, no taking a name in line on another phone, DJ can undo.
- 2026-11-18 (replaces 2026-11-09; went 3 → 5 → back to 3 the same night at Steve's ask) Singer on stage + next 3 are fixed; DJ can only remove them, not move them. Reason: Steve asked. Other paid/DJ locks below #4 still only stop move-ups and new sign-ups.
- 2026-11-08 KJ Total Package App is a later build: Render service suspended, code stays on GitHub; stop syncing Dive changes into it.
- 2026-11-08 ACASA workspace is live and must not be touched. Catalog app belongs in MY APPS.

## Open items
- Four-app cleanup stage 2 (optional): rebuild tab contents natively instead of iframes; Owner "Tonight" with money tiles like the mockup.
- ANTHROPIC_API_KEY in Render for menu photo reading.
- CATALOG-ETL-BUILD still used? Move active-customer-mapping to MY APPS, delete CATALOG BUILD.
- Twilio: close or park (Steve).
- Website: confirm Instagram handle; Yelp phone fix (Steve).
