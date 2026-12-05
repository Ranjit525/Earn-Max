# Refer & Earn Web App

Mobile-first, dark glass + neon web app. Pure HTML / CSS / JavaScript + Firebase Firestore (free Spark plan).
Hosted free on GitHub Pages. No build tools.

```
index.html          User app (login, tasks, wallet, referrals)
admin.html          Admin panel (users + withdrawals)
firebase-config.js  <- PASTE YOUR FIREBASE KEYS HERE
firestore.rules     Paste into Firebase > Firestore > Rules
css/style.css
js/common.js  js/app.js  js/admin.js
```

## Rules built in
- Referral reward Rs 3 -> paid to the referrer when the referred user completes all 3 Telegram tasks. Self-referral and double rewards are blocked.
- Telegram tasks: Rs 2 per channel (Rs 6 total). Open channel -> 10 s timer -> enter @username -> credited. A channel can't be claimed twice, and the same @username can't claim the same channel on two accounts.
- Withdrawal: minimum Rs 15, amount is deducted immediately and logged as `Pending`. Admin can "Approve / Mark Paid" or "Reject / Refund" (refund returns the amount to the user's wallet).

---

## STEP 1 - Firebase (free)  *(use Chrome on your phone, tick "Desktop site" if the console looks cramped)*
1. Go to https://console.firebase.google.com and sign in with Google.
2. **Add project** -> name it (e.g. `referearn`) -> turn Google Analytics off -> Create.
3. **Build > Firestore Database > Create database** -> choose a location near you (e.g. `asia-south1`) -> **Production mode** -> Enable.
4. **Build > Authentication > Get started > Sign-in method > Email/Password > Enable > Save.**
5. **Authentication > Users > Add user**: email `admin@example.com` (use your own email) and a password = your **Admin Passcode** (min 6 chars). Remember both.
6. **Firestore > Rules** tab: delete everything, paste the content of `firestore.rules`, and change `'admin@example.com'` to your admin email. Click **Publish**.
7. **Project settings (gear icon) > General > Your apps > Web (`</>`)** -> register app (any nickname) -> copy the `firebaseConfig` values.
8. Open `firebase-config.js` and replace every `PASTE_...` with your values. Set `ADMIN_EMAIL` to the same admin email.
   (Edit on GitHub: open the file > pencil icon > Commit changes.)
9. **Authentication > Settings > Authorized domains > Add domain**: `YOURUSERNAME.github.io`

## STEP 2 - Upload to GitHub from your phone
1. Create a free account at https://github.com, then **+ > New repository** -> name `refer-earn` -> **Public** -> Create.
2. Unzip this ZIP on your phone (Files app > long-press the zip > Extract).
3. In the repo tap **Add file > Upload files** and select **all files and the `css` and `js` folders**.
   *If your phone can't upload folders*: tap **Add file > Create new file**, type `css/style.css` as the name (the slash creates the folder), paste the file contents, commit. Repeat for `js/common.js`, `js/app.js`, `js/admin.js`.
4. Tap **Commit changes**.
5. **Settings > Pages > Source: Deploy from a branch > Branch: `main` / `(root)` > Save.** Wait 1-2 minutes.

## STEP 3 - Open & test
- User app: `https://YOURUSERNAME.github.io/refer-earn/`
- Admin panel: `https://YOURUSERNAME.github.io/refer-earn/admin.html` (enter your Admin Passcode)

Test:
1. Register user **A**, open **Refer** tab, copy the invite link.
2. Open the link in a private/incognito tab (or another phone/browser). Register user **B**.
3. As B, complete the 3 tasks (use any valid-looking @username, e.g. `@testuser_b1`). A should get Rs 3 and B Rs 6.
4. Earn Rs 15 total on one account (A needs 3 tasks + 3 referrals, or edit a balance in Firebase for testing), open **Wallet**, enter UPI ID, request withdrawal.
5. In admin.html > **Withdrawals** -> **Approve / Mark Paid** or **Reject / Refund**. The user's wallet updates live.

---

## IMPORTANT - honest limitations (read before real money)
- **Telegram membership is NOT truly verified.** A static site cannot check it; users type their @username. Anyone can type a fake one. A real check needs a Telegram bot + server.
- **Client-side balances can be tampered with.** With only a static site + Firestore and no server code, a technical user can use browser dev tools to call Firestore directly. The rules limit each balance change to +Rs 3, block editing other users' identity fields, and stop direct admin actions, but they cannot stop repeated tiny increases. **Always review users (balance vs. tasks/referrals) in the admin panel before paying anyone.** For a public launch, move reward logic to Cloud Functions (needs Blaze plan) or another backend.
- Passwords are hashed in the browser (PBKDF2) but password hashes are readable per-username, so users should use unique passwords.
- Pay withdrawals manually from your own UPI app, then tap "Mark Paid". You are responsible for paying what you promise, and for following local laws and Telegram/UPI terms.
