# ILA Office

Accounting and tax suite for **PT ILA Global Consulting**: multi-entity bookkeeping, Indonesian tax compliance,
payroll, invoicing, and a directory of client companies, contacts and vendors. The books module is multi-entity so the
same system keeps ILA's own accounts and the accounts of every client company ILA manages.

Stack: Next.js 15 (App Router) · React 19 · Tailwind 4 · Supabase (Postgres, optional) · zod. Runs with a local
JSON store when Supabase is not configured.

## Run locally
```bash
cd ila-office
npm install
cp .env.example .env.local
npm run seed      # admin user, ILA entity + chart of accounts, service catalogue, vendors, demo client
npm run dev       # http://localhost:3100
```
Sign in with `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` from `.env.local` (or create the first admin on the login
page when no user exists).

## Checks
```bash
npm run typecheck && npm run test && npm run build
```

## Modules
| Area | Path | What it covers |
|---|---|---|
| Clients | `app/clients` | Directory of client companies (with their recurring engagements), contacts, vendors (notaries, Kanim agents, suppliers) and the price list used on ILA's invoices. A client is created once: the company form (also the dashboard's "New client") creates the company and, with "ILA keeps the books" ticked, its set of books, so it is available at once under Books, Tax and Payroll. A company can be deleted from its page after a confirmation that lists what goes with it; one that is named on an invoice or a bill, or whose books hold anything, is kept and set to inactive instead. |
| Books | `app/books/[entityId]` | Send-to-client button on invoices (PDF attached, ILA wording, Resend), a numbered payment receipt for every payment received on an invoice (same layout as the invoices; print, PDF, email to the client), invoice settings per entity (colours, logo, language, prices with or without PPN, payment term, settlement notes, signature; live preview), chart of accounts (PSAK-style, bilingual), journals (manual entries editable in place with a revision history; the entry of an expense or deposit has an Edit button that opens that document), sales invoices and purchase bills (PPN, withholding), receipts and payments, expenses and deposits recorded straight against a bank or cash account (a PPh withholding goes on a negative line so the bank line is the net amount; a posted one can be edited in place, the journal keeping its number and its previous version), supporting documents attached to invoices, bills, journals, expenses, deposits, assets, payroll runs, employees, tax obligations, entities and directory records, exchange rates filled in from Bank Indonesia for the document date on every foreign-currency form (decimals accepted), month-end FX revaluation of foreign-currency bank balances at the closing rate, recurring transactions (an invoice, bill, expense, deposit or manual journal repeated weekly, monthly, quarterly, six-monthly or yearly by a daily run, with pause, end date and run history), bank statement import (PDF e-statements from BCA, BNI, BRI, CIMB Niaga, Mandiri and OCBC NISP, each currency section checked against its running balance and sent to the bank account kept in that currency, which is created or corrected on the spot; OCBC xlsx, Mandiri Kopra csv, BNI xls and Aspire xlsx exports; any CSV with column mapping), an account of the existing chart suggested for every imported statement line (from the lines booked before, the parties of past journals and the bank wording) with one action to book the ticked lines, monthly bank reconciliation with sign-off (the bank accounts of a chart migrated from QuickBooks are connected to it by themselves), fixed assets (fiscal groups; purchases posted to a fixed-asset account register themselves for review, depreciation is posted automatically each month, and a sale or disposal catches up depreciation and books the gain or loss), general ledger (one account, or every account in one file), trial balance, P&L (period or monthly columns) and balance sheet (zero balances and empty sections hidden by default, with a "Show zero balances" switch), period locks; every report exports to CSV and Excel and the statements to PDF; amount fields format thousands as you type and account fields are type-ahead pickers. |
| Tax | `app/tax/[entityId]` | Compliance calendar per entity (the monthly milestones ILA runs: data by the 5th, prepare by the 10th, pay by the 10th, report by the 15th/20th, PPN by month end, LKPM quarterly, SPT Badan 30 April, SPT OP 31 March), PPh 21, PPh 23/26/4(2) bukti potong with Coretax bulk-import XML (BPU, BP21 and the monthly employee BPMP file), PPN register, PPh 25, annual CIT computation, LKPM data pack. |
| Payroll | `app/payroll/[entityId]` | Employees, BPJS, monthly runs with PPh 21 TER and December true-up, payslips, journal posting; PPh 21 methods gross, nett (company-borne, non-deductible) and gross-up (taxable tax allowance), employee BPJS shares payable by the company as a taxable allowance. |
| AI visibility | `app/visibility` | How often ChatGPT, Claude, Gemini and Perplexity name ILA when prospects ask, and who they name instead. A weekly run (and a "Run now" button) asks every tracked prompt to each assistant that has an API key, with its web search on, and stores the answer and its cited sources; pages show visibility, share of voice and tone, the prompts where ILA is missing, competitors, the most cited sites, a technical audit of ILA's public site as AI crawlers see it (robots.txt, firewall, sitemap, llms.txt, structured data, content without JavaScript), and article drafts written by Claude from web sources for a consultant to check. Logic in `lib/visibility/`. |
| Settings | `app/settings` | Sign-in security (two-step sign-in policy, reset, unlock; each user's own page is `/account/security`), Email (the Google Workspace mailbox, or any SMTP server, that invoices and receipts are sent from; password stored encrypted, test message, disconnect), API access (keys for a bot that finds invoices and receipts and emails them to the client; hashed, revocable, held to the customer's address on record unless created otherwise), Entities (one per set of books; created with the client company, from an existing one in one click, or in bulk for every client without books; an entity created here gets its client record too, and the legal details saved on either record are copied to the other), users and roles (team roles see every company; client logins see only the companies allocated to them, read-only), the guided migration of a whole company from QuickBooks (all its Excel exports at once: chart, complete journal history, open invoices and bills, checked against the QuickBooks trial balance), single-file imports with preview, CSV or Excel (HubSpot contacts, QuickBooks customers with their books; per entity: QuickBooks invoices, account list, trial balance as opening balances, journal history and bills), and the audit log (who created, edited, deleted, posted or voided each record, and when; filters and CSV export, admins only). |

The sales CRM (deal pipeline, quotes, projects with cost of sales, renewals, tasks) was built and then set aside to
focus on accounting and tax first; it is preserved in git under the tag `with-crm-v1`.

## Storage
`lib/db.ts` is the only data-access layer. With `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` set, each
collection is a Postgres table with an `id` and a `data` jsonb column (`supabase/schema.sql`). Without them,
collections live in `data/*.json`. Domain types are in `lib/types.ts`.

## Deploy
Follow [DEPLOY.md](DEPLOY.md): a Supabase project (run `supabase/schema.sql`), a Vercel project with
**Root Directory = `ila-office`** and the environment variables from `.env.example`, then create the first
administrator on the sign-in page (it seeds ILA's entity, price list and vendors). Hosted installations refuse to
run without Supabase. Put the app behind Cloudflare Access or a VPN when real client data is in: it holds
passport, tax and bank data.
