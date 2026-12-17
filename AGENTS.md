<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Local dev setup

If `npm run dev` fails with `'next' is not recognized`, `node_modules` is missing — run `npm install`.

If `npm install` fails with `ENOTEMPTY` errors during cleanup, `node_modules` is partially corrupted (usually from an interrupted previous install). Fix: delete the `node_modules` folder entirely, then run `npm install` again.

# Supabase auth troubleshooting

Symptom: sign-in returns **"Invalid login credentials"** (400 on `/auth/v1/token?grant_type=password`).

Supabase deliberately returns this generic message for both wrong password _and_ unconfirmed email, to avoid leaking which case applies. To tell them apart, check the user in the Supabase dashboard (Authentication → Users) or via SQL:

```sql
select email, email_confirmed_at, confirmed_at, banned_until
from auth.users
where email = 'user@example.com';
```

- If `email_confirmed_at` is `NULL` → the account is unconfirmed. The login page in this app actually surfaces a clearer "Email not confirmed" message once you're past the credentials check.
- If it's set and login still fails → the password itself is wrong.

**Confirming an account manually** (no email needed — useful when the default mailer is rate-limited):

```sql
update auth.users
set email_confirmed_at = now(),
    updated_at = now()
where email = 'user@example.com';
```

**Setting/resetting a password manually via SQL** (bypasses email reset flow):

```sql
update auth.users
set encrypted_password = crypt('new_password_here', gen_salt('bf')),
    updated_at = now()
where email = 'user@example.com';
```

Requires the `pgcrypto` extension (Supabase enables it by default; if missing, run `create extension if not exists pgcrypto;` first).

Note: `encrypted_password` is a one-way bcrypt hash — it can never be read back out as plaintext, by SQL or otherwise. There is no query that "shows" an existing password.

This manual-SQL approach is for admin/debugging use only. Real user-facing password changes must go through `supabase.auth.updateUser()` (authenticated session) or the Supabase Admin API — never raw SQL from application code.

## Email rate limits

Supabase's **default built-in mailer** (used when no custom SMTP is configured) has a very low send cap — a handful of confirmation/reset emails per hour, shared across the whole project. Repeated signup attempts, resends, or password-reset clicks during testing exhaust it fast, surfacing as `"email rate limit exceeded"`.

- Fix for testing: wait out the window (resets hourly), or confirm/reset accounts via the SQL above instead of triggering more emails.
- Fix for production: configure **custom SMTP** (Resend, SendGrid, Postmark, SES, etc.) under Authentication → Emails / SMTP Settings in the Supabase dashboard before allowing real signups. This is effectively mandatory before launch — without it, real users will hit the same rate limit and confirmation emails may not deliver reliably.

# Deploying to Render

1. Push the repo to GitHub/GitLab (Render deploys from a connected repo).
2. Render dashboard → New → Web Service → connect the repo.
3. Configure:
   - **Root directory:** `wacrm` (the Next.js app lives in this subfolder)
   - **Build command:** `npm install && npm run build`
   - **Start command:** `npm run start`
   - **Node version:** pin via `NODE_VERSION` env var to match local dev if needed
4. Add environment variables mirroring `.env.local` (see that file's inline comments for what each does):
   - `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`
   - `ENCRYPTION_KEY`, `META_APP_SECRET`
   - `NEXT_PUBLIC_SITE_URL` → set to the actual Render URL (e.g. `https://your-app.onrender.com`), not a placeholder
   - `NEXT_PUBLIC_APP_LOCALE`
   - Any optional vars actually in use (`META_APP_ID`, `AUTOMATION_CRON_SECRET`, `WHATSAPP_TEMPLATES_DRY_RUN`, AI assistant tuning vars)
5. In Supabase dashboard → Authentication → URL Configuration, add the Render URL as Site URL / Redirect URL — otherwise auth redirects and emailed links point to the wrong host.
6. Render redeploys automatically on push once connected.

Secrets note: `.env.local` values (service-role key, encryption key, Meta app secret) are real production credentials. Treat them like passwords — don't paste them into chats, tickets, or commits. Rotate them if they're ever exposed.

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->
