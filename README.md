# 💛 allHours

Tap an emoji, your person sees it instantly. No typing, no words.

A tiny web app for 2 people (couples or friends). Each person picks a
character, one creates a private space, the other joins with the invite
link/code, and then either person taps one of 12 statuses:

💼 busy (thinking of you) · 🍜 hungry · 😴 sleepy · 💬 free to chat ·
😊 happy · ❤️ miss you · 🫂 need a hug · 😢 sad · 🤒 sick · 🏠 home ·
☀️ good morning · 🌙 good night

One personal Memoji-style character pack is included
(`public/characters/`, chosen by picking the character face instead of
an animal). Note: anyone you share this app package or its public link
with can see that character. For a public version, each person would
generate and upload their own pack instead.

The other person sees it instantly, with a little pop animation. Old
statuses fade so it's obvious at a glance whether a status is current.

## Run it on your own computer

```bash
npm install
npm start
# open http://localhost:3000
```

To test with two people on one computer, open it in two different
browsers (or one normal + one private/incognito window), create a space
in one, and join with the invite code in the other.

Run the tests with `npm test`.

## Put it online (so two phones can use it)

The app needs one small server because statuses are shared live between
two phones. The easiest free option is [Render](https://render.com):

1. Put this folder in a GitHub repository.
2. On Render: **New → Web Service**, connect the repository.
   Render will read `render.yaml` and set everything up.
3. Deploy. You get a public link like `https://allhours.onrender.com`.
4. Open the link on your phone, create your space, tap 🔗 and send the
   invite link to your person.
5. On iPhone: open the link in Safari → Share → **Add to Home Screen**.
   It then opens like a normal app.

Free-tier notes: the server sleeps when nobody uses it, so the first
open after a quiet period can take ~30–60 seconds, and stored spaces
can reset when the server restarts. That's fine for testing; for daily
use, a small paid instance (or a database) fixes both.

## Push notifications (optional)

Without this, updates appear instantly while the app is open. With it,
your phone buzzes even when the app is closed.

1. Generate keys: `npx web-push generate-vapid-keys`
2. On Render, open your service → **Environment**, and add:
   - `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` (from step 1)
   - `VAPID_SUBJECT` = `mailto:you@example.com`
3. Redeploy, then in the app (added to Home Screen) tap 🔔 and allow
   notifications. Both people should do this.

On iPhone, notifications only work for web apps added to the Home
Screen (iOS 16.4+).

## Privacy & limits of this test version

- No accounts or passwords. The invite link/code **is** the key — anyone
  who has it can join, but a space holds 2 people maximum, so once you
  and your person are in, nobody else can get in. Don't post the link
  publicly.
- Only the current status is stored, no history.
- This is a test version for you and one other person, not yet a public
  product. Before opening it to the public it would need real accounts,
  a proper database, and abuse protection.

## What's next (ideas)

- Personal cartoon character pack generated from your photos, replacing
  the emoji in each status
- Native iPhone app with a Home Screen widget + Apple Watch complication
  (tap without opening anything)
- More statuses, custom statuses, groups of friends

## Character creation (optional, needs an API key)

On first open, each person can upload up to 10 photos to generate their own
Memoji-style character pack, and in the app the ＋ button generates a new
face from a typed mood (e.g. "tired"). Generation uses fal.ai's Nano Banana
edit model. To switch it on:

1. Create an account at fal.ai and add a small amount of credit
   (roughly $0.04 per generated image; a full pack is 2 images).
2. Create an API key in the fal.ai dashboard.
3. In Render: your service → Environment → add `FAL_KEY` with that key.
   Never put the key in chat, GitHub, or the app code.

Photos are sent to fal.ai only to create the character and are not stored
by this server. Generated faces are kept on the person's phone and synced
to their space. Daily limits: 3 packs per connection, 20 new faces per
person, 100 generations total (set `GEN_DAILY_CAP` to change the last one).
Without `FAL_KEY`, the app still works with emoji/built-in character and
shows "not switched on yet" for generation.

## GIF search (GIPHY)

The ＋ button's GIF tab searches GIPHY, like WhatsApp. It needs a free
GIPHY API key (beta key: 100 searches/hour, no fee):

1. Create an account at developers.giphy.com and create an app / API key.
2. In Render → your service → Environment, add `GIPHY_KEY` with that key.
3. Never put the key in chat, GitHub, or app code.

Without the key the GIF tab says "not switched on yet". Emoji statuses and
AI faces are unaffected.
