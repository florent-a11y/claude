import Link from "next/link";
import { notFound } from "next/navigation";
import { can, requireTeam } from "@/lib/auth";
import { companyDeletePlan } from "@/lib/company-delete";
import { Page, Card, Notice } from "@/components/ui";
import { SubmitButton } from "@/components/client";
import { deleteCompanyAction, setCompanyInactive } from "../../actions";

export const dynamic = "force-dynamic";

const n = (count: number, one: string, many: string) => `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;

/**
 * The confirmation before a company is deleted: what goes with it, what stays, or why it cannot go (rules in
 * lib/company-delete.ts). Nothing is deleted from here without the red button.
 */
export default async function DeleteCompany({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ error?: string }> }) {
  const me = await requireTeam();
  if (!can(me, "crm:write")) notFound();
  const { id } = await params;
  const sp = await searchParams;
  const plan = await companyDeletePlan(id);
  if (!plan) notFound();
  const back = `/clients/companies/${id}`;
  const blocked = plan.blockers.length > 0;
  const adminOnly = !blocked && plan.needsAdmin && !can(me, "admin");
  const books = plan.books;
  const withBooks = books?.empty
    ? [n(books.accounts, "account of the chart", "accounts of the chart"), ...(books.obligations ? [n(books.obligations, "tax calendar entry nobody worked on", "tax calendar entries nobody worked on")] : []), ...(books.bankAccounts ? [n(books.bankAccounts, "unused bank account", "unused bank accounts")] : []), ...(books.periods ? [n(books.periods, "period", "periods")] : [])]
    : [];
  return (
    <Page title={`Delete ${plan.company.name}`} subtitle="Client companies" breadcrumbs={[{ href: "/clients/companies", label: "Client companies" }, { href: back, label: plan.company.name }, { label: "Delete" }]}>
      {sp.error && <div className="mb-4" data-testid="form-error"><Notice tone="red">{sp.error}</Notice></div>}
      <div className="max-w-3xl space-y-4">
        {blocked ? (
          <Card title="This company cannot be deleted">
            <ul className="list-disc space-y-2 pl-5 text-sm" data-testid="delete-blockers">{plan.blockers.map((b) => <li key={b}>{b}</li>)}</ul>
            <p className="mt-4 text-sm text-ink-500">
              {plan.company.status === "inactive"
                ? "It is already inactive: it stays in the directory with its history and does not count as an active client."
                : "Set it to inactive instead: it stays in the directory with its history and no longer counts as an active client."}
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              {plan.company.status !== "inactive" && <form action={setCompanyInactive.bind(null, id)}><SubmitButton>Set to inactive</SubmitButton></form>}
              <Link href={back} className="btn-secondary">Back to the company</Link>
            </div>
          </Card>
        ) : (
          <Card title="What will be deleted">
            <ul className="list-disc space-y-2 pl-5 text-sm" data-testid="delete-plan">
              <li><span className="font-medium">{plan.company.name}</span> is removed from the directory{plan.engagements ? `, with its ${n(plan.engagements, "running subscription", "running subscriptions")}` : ""}.</li>
              {books && <li>Its books (<span className="font-medium">{books.name}</span>) are empty and are deleted with it: {withBooks.join(", ")}. Nothing was ever recorded in them.</li>}
              {plan.booksStayWith && <li>Its books (<span className="font-medium">{plan.booksStayWith.books}</span>) are also the books of {plan.booksStayWith.company} and stay with that company.</li>}
              {plan.activitiesRemoved > 0 && <li>{n(plan.activitiesRemoved, "timeline entry is", "timeline entries are")} removed.</li>}
              {plan.files > 0 && <li>{n(plan.files, "attached file is", "attached files are")} deleted.</li>}
              {plan.contacts > 0 && <li>{n(plan.contacts, "contact stays", "contacts stay")} in the directory, no longer linked to this company{plan.activitiesKept ? `, with ${n(plan.activitiesKept, "timeline entry", "timeline entries")}` : ""}.</li>}
              <li>The audit trail keeps a record of the deletion. It cannot be undone.</li>
            </ul>
            {adminOnly ? (
              <div className="mt-4"><Notice>Only an administrator can delete a company together with its books. Ask an administrator, or set the company to inactive.</Notice></div>
            ) : null}
            <div className="mt-4 flex flex-wrap gap-2">
              {!adminOnly && <form action={deleteCompanyAction.bind(null, id)}><SubmitButton className="btn-danger" pendingText="Deleting…">Delete this company</SubmitButton></form>}
              {adminOnly && plan.company.status !== "inactive" && <form action={setCompanyInactive.bind(null, id)}><SubmitButton>Set to inactive</SubmitButton></form>}
              <Link href={back} className="btn-secondary">Cancel</Link>
            </div>
          </Card>
        )}
      </div>
    </Page>
  );
}
