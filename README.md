# Recall — flashcards (PWA)

Spaced-repetition flashcards that run in your browser and install on your iPhone home screen and your PC.

**This repository only holds the app's code.** Your cards are stored on each device. If you turn on sync, they are also kept as **encrypted** files in a separate private repo (see below), the same way Crypto Tracker does it.

## Features
- **Scientific scheduling:** FSRS-5 (Free Spaced Repetition Scheduler, also used by Anki). Each card has a memory stability and difficulty; it comes back when your chance of recalling it drops to your target retention (90% by default).
- **Study:** Again / Hard / Good / Easy, with the next interval shown on each button. Undo, daily new-card limit per deck, "learn 10 more". On a computer: Space shows the answer, H hides it again, 1–4 rate, Z undoes, E edits.
- **Decks:** drag the dots on the left of a deck to reorder (or focus them and use the arrow keys). The switch turns studying on or off for that deck; its cards and progress are kept. Order and switches sync.
- **Rich cards:** bold, italic, underline, strikethrough, large text, highlight, red/blue/green text, lists, code, and pictures (Image button, paste, or drag and drop). Photos are shrunk and converted to JPEG.
- **CSV import/export:** front, back, tags and deck columns; comma, semicolon or tab. Exports can include review progress, and re-importing restores it.
- **Browse, stats, settings:** search, suspend, reset, delete; 30-day review chart, 14-day forecast, streak, true retention.
- **Sync between phone and PC** through an encrypted file in a private GitHub repo. Works offline; syncs when you're back online.

## Put it on GitHub Pages (5 minutes, free)
1. On github.com: **New repository** → name `flashcards` → **Public** (GitHub Pages is free only for public repos; only code goes there) → Create.
2. **Add file → Upload files** → drag in **everything from this folder** (including the `icons` and `vendor` folders and the `.nojekyll` file) → Commit.
3. **Settings → Pages** → Source: *Deploy from a branch* → Branch: `main`, folder `/ (root)` → Save.
4. After about a minute the app is live at `https://ralizada.github.io/flashcards/`.

## Install it
- **iPhone:** open the URL in **Safari** → **Share** → **Add to Home Screen**, then always open it **from the Home Screen icon**. The installed app keeps its own data, separate from Safari, so set up sync from inside the installed app.
- **PC:** open the URL in **Edge or Chrome** and click the **Install** icon in the address bar (or ⋯ → Apps → Install).

## Set up sync (once, about 5 minutes)
1. **Create the data repo:** github.com/new → name `flashcards-data` → **Private** → Create.
2. **Give a token access to it.** Either edit your existing *crypto-tracker sync* token (github.com/settings/personal-access-tokens → the token → Repository access → add `flashcards-data`), or create a new fine-grained token:
   - Repository access: **Only select repositories** → `flashcards-data`
   - Permissions → Repository permissions → **Contents: Read and write** (nothing else)
3. **On the first device:** Settings → Sync between devices → repo `Ralizada/flashcards-data`, the token, and a **passphrase** → Connect & sync.
4. **On the other device:** same repo, a token with access, **same passphrase** → Connect & sync. It downloads everything.

From then on the app syncs when it opens, when you come back to it, and a few seconds after each change. The dot at the top right shows the state; tap it to sync now.

**About security**
- Cards, progress, settings and pictures are encrypted on your device with AES-256 before upload; the key comes from your passphrase. GitHub only stores unreadable data.
- **Write the passphrase down.** Without it the synced copy can't be decrypted (each device still keeps its own data).
- The token and passphrase stay on each device. A wrong passphrase never overwrites the synced file.
- Edits made on two devices are both kept: each card is merged on its own and the most recent change to a given card wins.

## Moving cards from the claude.ai version
In the claude.ai version: **Export** → All decks → tick *Include review progress* → Download CSV. Here: **Import** → choose that file → keep *Restore review progress* ticked. Pictures added there don't carry over; re-add them here.

## Good to know
- **Back up now and then:** Settings → Export full backup (.json), which includes pictures. Restore merges it back in.
- **Updating the app:** upload the changed files to the repo. The app picks up the new version next time it's opened online; Settings → Check for app update forces it.
- Third-party code in `vendor/`: DOMPurify (sanitises card HTML) and PapaParse (CSV), with their licences.
