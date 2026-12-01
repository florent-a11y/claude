# ILA Office online: Vercel + Supabase

This puts ILA Office on a web address your team signs in to, with the data in a Postgres database in Singapore.

> **Current installation (27 Nov 2026):** the app runs at <https://office.ilaglobalconsulting.com> from the `main`
> branch. Pages opened at the first address, <https://ila-office.vercel.app>, are sent there (`MOVED_HOSTS` in
> `middleware.ts`; its API routes still answer, for the scheduled jobs). Vercel project `ila-office`, functions in
> Singapore; the address is a CNAME record `office` at Hostinger pointing to the target Vercel shows under
> Settings → Domains. Supabase project `ila-office` (`qrrcsfznyppiirpxejxs`, Singapore) in the organisation
> **ILA Global Consulting** on the Pro plan (daily backups kept 7 days, never paused). The steps below are kept for a
> rebuild or a second installation.

Budget about 30 minutes. You need a GitHub account that can see the repository (you have one), a Supabase account
and a Vercel account; both sign up with GitHub.

## 1. Database (Supabase, ~10 minutes)

1. Go to <https://supabase.com>, sign in with GitHub, create an organisation (ILA Global Consulting).
2. **New project**: name `ila-office`, region **Southeast Asia (Singapore)**, generate a strong database password
   and save it in your password manager (the app does not use it, but you need it for backups).
3. When the project is ready, open **SQL Editor → New query**, paste the whole content of
   `ila-office/supabase/schema.sql` (open it on GitHub, click *Raw*, select all, copy) and press **Run**.
   It creates the 24 tables the app uses. Running it again later is harmless.
4. Open **Project Settings → API** and copy two values for the next step:
   - **Project URL** (looks like `https://abcdefgh.supabase.co`)
   - a **secret key**: under *Secret keys* click *Create new API key*, name it `vercel` and copy the `sb_secret_…`
     value (shown once; it can be revoked on its own later). The legacy `service_role` key works too. Either one
     bypasses every database rule: paste it only into Vercel, never into a chat, a document or the browser.

## 2. Hosting (Vercel, ~10 minutes)

1. Go to <https://vercel.com>, sign in with GitHub, **Add New… → Project**, import `florent-a11y/claude`.
2. In the import screen:
   - **Root Directory**: click *Edit* and choose `ila-office`. (Framework is detected as Next.js.)
   - **Environment Variables**: add these, one by one.

     | Name | Value |
     |---|---|
     | `SESSION_SECRET` | a long random string: in Terminal run `openssl rand -base64 48` and paste the result |
     | `TWO_FACTOR_KEY` | another long random string, made the same way; seals the two-step sign-in secrets (see §7b) |
     | `SUPABASE_URL` | the Project URL from step 1 |
     | `SUPABASE_SERVICE_ROLE_KEY` | the service_role key from step 1 |
     | `RESEND_API_KEY` | optional: only when mail is not sent through a mailbox connected under Settings → Email (see §6) |
     | `EMAIL_FROM` | optional, e.g. `PT ILA Global Consulting <invoices@ilaglobalconsulting.com>` |
     | `EMAIL_REPLY_TO` | optional, e.g. `florent@ilaglobalconsulting.com` |

3. Press **Deploy** and wait for the confetti (1–2 minutes).
4. Production deploys from `main`; every merge into `main` redeploys automatically. In **Settings → Functions**
   set the region to Singapore (`sin1`) so the app runs next to the database.
5. Open the deployment URL (something like `https://claude-xyz.vercel.app`). Add `/api/health` to it: you
   should see `"storage":"supabase","database":"ok"`. If it says `missing-schema`, step 1.3 did not run;
   if `unconfigured`, the environment variables are missing or the deployment predates them (redeploy).

## 3. First login (2 minutes)

Open the URL. The sign-in page offers **Create the first administrator**: enter your name, email and a password
of at least 10 characters. The app then loads ILA's own entity with its chart of accounts, the price list and the
vendor list, and (if you leave the box ticked) a fictional demo client with its own books for the team to
practise on. You land on the dashboard signed in as admin.

## 4. Staff accounts

**Settings → Users → Add a user.** One account per person, with the role that matches the job:

| Role | Sees | Can change |
|---|---|---|
| Admin | everything | everything, including users and entities |
| Accountant (tax team) | everything | books, bank reconciliation, tax, payroll |
| Consultant | everything | client companies, contacts, vendors, price list |
| Viewer | everything | nothing |
| Client | only the companies allocated to it | nothing |

Give each person a temporary password and ask them to tell you when they are in; you can reset a password
from the same page at any time (there is no self-service reset yet). Everyone signs in at the same URL.

## 5. Client logins (optional)

Create the user with the role **Client** and tick the companies it may see. The client gets its own
dashboard (upcoming filings, cash position), its books, tax calendar and bank reconciliation, read-only.

## 6. Nice to have

- **Your own address**: Vercel → Settings → Domains → add `office.ilaglobalconsulting.com`, then create the
  CNAME record Vercel shows at your DNS provider. HTTPS is automatic.
- **Invoice emails**: create a free account at <https://resend.com>, verify the domain
  `ilaglobalconsulting.com` (three DNS records), create an API key and set `RESEND_API_KEY` and `EMAIL_FROM`
  in Vercel → Settings → Environment Variables, then redeploy. Until then the Send button opens your mail app
  with the PDF to attach.
- **Updates**: every change merged into `main` redeploys automatically; the team just reloads.

  **Preferred: the team's own mailbox.** No variable is needed. An administrator opens Settings → Email, chooses Google Workspace / Gmail, enters the mailbox and an app password of that mailbox (Google Account → Security → 2-Step Verification → App passwords) and presses Connect; the sign-in is checked before anything is stored, and the password is kept encrypted under `TWO_FACTOR_KEY`. Once a mailbox is connected it is used instead of Resend.

## 7. Plans, cost and safety

- Vercel's free *Hobby* plan is for personal projects; company use needs **Pro** (about USD 20 per month per
  team member). Supabase's free plan **pauses a project after a week without traffic**; move to **Pro**
  (about USD 25 per month, includes daily backups) once real client data is in. Both cancel any time.
- Turn on two-factor authentication on GitHub, Vercel and Supabase. The database holds passports, tax and
  bank data: when the team is comfortable, put the address behind Cloudflare Access or a VPN as well.
- The laptop copy keeps working for experiments; its data is separate from the online database. Nothing from
  the laptop is uploaded automatically.

## 7b. Sign-in security

- **Two-step sign-in.** Each user turns it on under **Account security** (foot of the menu): scan the QR code with
  an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password, Authy), type a first code, save the
  eight recovery codes shown once. Sign-in then asks for the password and a 6-digit code. An administrator makes it
  **required** under Settings → Users → Sign-in security (for the team, or for everyone): a user without it is taken
  to the setup right after the password at the next sign-in and can open nothing else first.
- **Lost phone.** A recovery code signs in once. With none left, an administrator clicks **Reset** in the Two-step
  column of Settings → Users; the password alone then signs in until the user sets it up again. If the only
  administrator is locked out with no recovery code, `npm run reset-password` (see §8, "Nobody can sign in") sets a
  new password and removes that account's two-step sign-in and any lock.
- **Lock.** Five wrong passwords or codes in a row lock an account for 15 minutes. An administrator can unlock it
  at once (Settings → Users), and a password reset unlocks it too.
- **Own password.** Every user changes their own password under Account security; administrators still reset one
  from Settings → Users.
- **Keys.** The authenticator secrets are stored encrypted under `TWO_FACTOR_KEY` (Vercel environment variable, a
  long random string; set on this installation on 27 Nov 2026). **Never change or delete it**: every authenticator
  code would fail until each user is reset (recovery codes keep working). With it in place `SESSION_SECRET` can be
  renewed at any time, which only signs everyone out. On an installation without `TWO_FACTOR_KEY` the secrets are
  sealed under `SESSION_SECRET`; adding the key later is safe, since such a secret still opens and is sealed again
  under the new key at its owner's next sign-in. Renew `SESSION_SECRET` only once everyone has signed in after that.
- **Renewing the keys** (do it once after go-live, then whenever someone who had access leaves): in Vercel →
  Settings → Environment Variables replace `SESSION_SECRET` and `CRON_SECRET` with new random strings
  (`openssl rand -base64 48`); in Supabase → Project Settings → API create a new secret key, put it in
  `SUPABASE_SERVICE_ROLE_KEY` and revoke the old one; then redeploy. Never paste a key into a chat or an email.
- **Accounts behind the app.** Turn on two-factor authentication on GitHub, Vercel, Supabase and Hostinger: whoever
  holds one of those accounts can reach the data or the address.

## 8. If something goes wrong

| Symptom | Fix |
|---|---|
| Build fails on Vercel | Root Directory must be `ila-office` (Settings → General). |
| Page says "Database not configured" | Add the three environment variables in Vercel and redeploy. |
| `/api/health` says `missing-schema` | Run `supabase/schema.sql` in the Supabase SQL editor. |
| Nobody can sign in | On your Mac, put `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in `ila-office/.env.local`, then `npm run reset-password -- you@ilaglobalconsulting.com "new password"`. It works against the online database. |
| Invoice email does not send | Resend is not configured (see §6); the mailto fallback still works. |

## Bank Indonesia rates (cron)

`vercel.json` schedules `GET /api/fx/sync` every weekday at 12:00 WIB (05:00 UTC): it reads Bank Indonesia's Kurs Transaksi table of the day and caches every currency in the `fx_rates` table, so the forms and the month-end revaluation find past dates without calling BI again. Vercel authenticates the call with the `CRON_SECRET` environment variable (production; already set): keep it, and rotate it from the project's Environment Variables page if it ever leaks. An admin can also call the route from a signed-in browser (`/api/fx/sync?date=YYYY-MM-DD`) to backfill one day. If BI changes its page, the forms simply ask for the rate by hand until `lib/fx-core.ts` is adjusted.

## AI visibility

The AI visibility module (`/visibility`) needs three things on a hosted installation:

1. **Tables.** Re-run `supabase/schema.sql` in the Supabase SQL editor (safe to re-run): it adds `visibility_prompts`, `visibility_runs`, `visibility_answers`, `visibility_audits` and `visibility_articles`.
2. **API keys**, one per assistant to track, as Vercel environment variables (Production), then redeploy: `ANTHROPIC_API_KEY` (Claude; also rates tone, suggests prompts and drafts articles), `OPENAI_API_KEY` (ChatGPT), `GEMINI_API_KEY` (Gemini), `PERPLEXITY_API_KEY` (Perplexity). An assistant without a key is skipped; the Settings tab shows which are connected. Each provider bills its own key.
3. **Schedule.** `vercel.json` starts a run every Sunday 18:00 UTC (Monday 02:00 in Bali) and three later entries finish it, authenticated with `CRON_SECRET` like the other crons. A run is resumable: one invocation asks questions for about two minutes, so the route needs a function duration of 300 seconds (the default with Fluid Compute).

If a provider retires a model, set `VISIBILITY_OPENAI_MODEL`, `VISIBILITY_GEMINI_MODEL`, `VISIBILITY_PERPLEXITY_MODEL` or `VISIBILITY_CLAUDE_MODEL` instead of changing code.
