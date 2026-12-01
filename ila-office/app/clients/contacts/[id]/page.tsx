import Link from "next/link";
import type { ReactNode } from "react";
import { notFound } from "next/navigation";
import { requireUser, can, canAccessEntity, isClient } from "@/lib/auth";
import { db } from "@/lib/db";
import { fmtDate } from "@/lib/dates";
import { fullName } from "@/lib/util";
import { ENTITY_TYPE_SHORT } from "@/lib/types";
import { Page, Card, DL, Badge, Notice, statusTone } from "@/components/ui";
import { Attachments, CRM_SCOPE } from "@/components/Attachments";
import { activitiesFor, lookups } from "../../_lib/server";
import { Timeline } from "../../_components/Timeline";
import { LANGUAGE_LABELS } from "../ContactForm";

export const dynamic = "force-dynamic";

export default async function ContactDetail({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | undefined>> }) {
  const me = await requireUser();
  const { id } = await params;
  const sp = await searchParams;
  const contact = await db.get("contacts", id);
  if (!contact) notFound();
  const [l, activities] = await Promise.all([lookups(), activitiesFor((a) => a.contactId === id)]);
  const client = isClient(me);
  if (client && !contact.companyIds.some((cid) => canAccessEntity(me, l.companies.get(cid)?.entityId))) notFound();
  const name = fullName(contact) || "(no name)";
  const companies = contact.companyIds.map((cid) => l.companies.get(cid)).filter((c): c is NonNullable<typeof c> => Boolean(c));
  const write = can(me, "crm:write");
  const path = `/clients/contacts/${id}`;
  return (
    <Page title={name} subtitle={<span>{contact.nationality ? `${contact.nationality} · ` : ""}{contact.email ?? ""}{contact.phone ? ` · ${contact.phone}` : ""}</span>}
      breadcrumbs={[{ href: "/clients/contacts", label: "Contacts" }, { label: name }]}
      actions={<>
        {write && <Link href={`/clients/contacts/${id}/edit`} className="btn-primary">Edit</Link>}
      </>}>
      {!client && (sp.error ? <div className="mb-4"><Notice tone="red">{sp.error}</Notice></div> : sp.ok ? <div className="mb-4"><Notice tone="green">{sp.ok}</Notice></div> : null)}
      {contact.addedByApiKey && <div className="mb-4" data-testid="entered-by-key"><Notice>Entered by {contact.addedByApiKey}. Check the email address, then open Edit and save to confirm it. Until then, a bot held to the address on record does not send documents to it.</Notice></div>}
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,2fr)]">
        <div className="min-w-0 space-y-4">
          <Card title="Details">
            <DL items={[
              ["Email", contact.email ? <a className="text-brand-600 underline" href={`mailto:${contact.email}`}>{contact.email}</a> : "—"],
              ["Phone", contact.phone ?? "—"],
              ["WhatsApp", contact.whatsapp ? <a className="text-brand-600 underline" href={`https://wa.me/${contact.whatsapp.replace(/\D/g, "")}`} target="_blank" rel="noreferrer">{contact.whatsapp}</a> : "—"],
              ["Nationality", contact.nationality ?? "—"], ["Language", contact.language ? LANGUAGE_LABELS[contact.language] ?? contact.language : "—"],
              ["Date of birth", fmtDate(contact.dateOfBirth)],
              ["Passport", contact.passportNumber ? `${contact.passportNumber} · exp. ${fmtDate(contact.passportExpiry)}` : "—"],
              ...(client ? [] : [
                ["Source", contact.source ?? "—"], ["Owner", l.user(contact.ownerUserId)],
                ["Tags", contact.tags.length ? <span className="space-x-1">{contact.tags.map((t) => <Badge key={t}>{t}</Badge>)}</span> : "—"],
                ["Drive", contact.driveFolderUrl ? <a className="text-brand-600 underline" href={contact.driveFolderUrl} target="_blank" rel="noreferrer">Open folder</a> : "—"],
                ["HubSpot / QBO", [contact.hubspotId, contact.qboCustomerId].filter(Boolean).join(" / ") || "—"],
                ["Created", fmtDate(contact.createdAt.slice(0, 10))],
              ] as Array<[string, ReactNode]>),
            ]} />
            {contact.notes && !client && <p className="mt-3 whitespace-pre-wrap rounded-lg bg-slate-50 p-2 text-sm">{contact.notes}</p>}
          </Card>
          <Card title="Companies" actions={write && <Link href={`/clients/companies/new?contactId=${id}`} className="text-xs text-brand-600 underline">New company</Link>}>
            {companies.length === 0 ? <p className="text-sm text-ink-500">Not linked to a company.</p> : (
              <ul className="divide-y divide-slate-100 text-sm">
                {companies.map((co) => (
                  <li key={co.id} className="flex items-center justify-between gap-3 py-2">
                    <span className="min-w-0">
                      <Link href={`/clients/companies/${co.id}`} className="cell font-medium hover:underline">{co.name}</Link>
                      <span className="cell-sub">{ENTITY_TYPE_SHORT[co.type]}{co.region ? ` · ${co.region}` : ""}{co.primaryContactId === id ? " · primary contact" : ""}</span>
                    </span>
                    <Badge tone={statusTone(co.status)}>{co.status}</Badge>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {/* Internal documents (passport copy, KITAS, agreements): never shown to client logins. */}
          {!client && <Attachments entityId={CRM_SCOPE} docType="contact" docId={contact.id} items={contact.attachments ?? []} canWrite={write} backTo={path} />}
        </div>
        <div className="min-w-0 space-y-4">
          {!client && <Timeline activities={activities} refs={{ contactId: id, companyId: contact.companyIds[0] }} backPath={path} canWrite={write} />}
        </div>
      </div>
    </Page>
  );
}
