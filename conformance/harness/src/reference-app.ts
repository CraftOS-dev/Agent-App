/**
 * The reference Agent App the conformance harness drives: a small Kanban board
 * built on `@a2app/adapter-core`'s in-memory binding. It is a conforming A2App
 * app in the embedded-middleware form. The suites in `conformance/suites/*.yaml`
 * assert its behavior over real HTTP + the CLI, so "conformant" is a checkable
 * claim, not a hope.
 */
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import {
  createA2App,
  createA2AppServer,
  MemoryBinding,
  type A2App,
  type SeedCredential,
} from "@a2app/adapter-core";
import type { NormalizedField } from "@a2app/rules";

const listFields: NormalizedField[] = [
  { name: "title", type: "string", required: true, max: 120 },
  { name: "position", type: "number" },
];

const cardFields: NormalizedField[] = [
  { name: "title", type: "string", required: true, max: 200 },
  { name: "list", type: "ref", entity: "lists" },
  { name: "priority", type: "enum", values: ["none", "low", "medium", "high", "urgent"] },
  { name: "due", type: "string", max: 10, dayKey: true },
  { name: "done", type: "boolean" },
  { name: "created", type: "datetime", readOnly: true },
];

export const FULL_TOKEN = "a2app_conformance_full";
export const READONLY_TOKEN = "a2app_conformance_readonly";
export const SECOND_TOKEN = "a2app_conformance_second";
export const ADMIN_TOKEN = "a2app_conformance_admin";

const grants: SeedCredential[] = [
  { token: FULL_TOKEN, credentialId: "cred_full", agentName: "conformance", principal: "owner", scopes: ["*"] },
  {
    token: "a2app_conformance_writer",
    credentialId: "cred_rw",
    agentName: "writer",
    principal: "owner",
    scopes: ["data:cards:read", "data:cards:write", "data:lists:read", "data:lists:write"],
  },
  {
    token: READONLY_TOKEN,
    credentialId: "cred_ro",
    agentName: "reporter",
    principal: "owner",
    scopes: ["data:cards:read", "data:lists:read"],
  },
  // A second caller with the destructive operation's scope: an approval request
  // is the asking credential's, and this is the one that did not ask.
  { token: SECOND_TOKEN, credentialId: "cred_second", agentName: "second", principal: "owner", scopes: ["op:archive-board"] },
  // The admin credential: the host's own tools, acting for the person. It is
  // what decides an approval request here (spec/v0_2/approvals.md).
  { token: ADMIN_TOKEN, credentialId: "cred_local", agentName: "host", principal: "owner", scopes: ["*"], admin: true },
];

export interface ReferenceApp {
  app: A2App;
  server: Server;
  url: string;
  port: number;
  fullToken: string;
  readonlyToken: string;
  close(): Promise<void>;
}

export function buildReferenceApp(): A2App {
  const doneCards = async (list: unknown): Promise<{ id: string; title: string }[]> =>
    (await binding.listRecords("cards", {})).items
      .filter((card) => card["done"] === true && card["list"] === list)
      .map((card) => ({ id: card.id, title: String(card["title"]) }))
      .sort((a, b) => (a.id < b.id ? -1 : 1));

  const binding: MemoryBinding = new MemoryBinding({
    appId: "conformance_kanban",
    appName: "Conformance Kanban",
    adapterVersion: "0.1.0",
    entities: {
      lists: {
        fields: listFields,
        module: "board",
        summary: "columns the cards move through",
        seed: [
          { id: "list_todo", title: "To Do", position: 1 },
          { id: "list_doing", title: "Doing", position: 2 },
        ],
      },
      cards: {
        fields: cardFields,
        module: "board",
        summary: "the work itself",
        seed: [{ id: "card_seed", title: "Welcome card", list: "list_todo", priority: "low", created: "2026-07-30T00:00:00.000Z" }],
      },
    },
    operations: {
      "archive-board": () => ({ archived: true, at: "2026-07-31T09:15:00.000Z" }),
      "count-cards": () => ({ count: 1 }),
      // Echoes its target: the record id reaches an operation only when the
      // caller's path was bound to the declared parameter, and a runner that
      // returned a bare ok would make that indistinguishable from a no-op.
      // Destructive, and its arguments do not say which cards go: so it names a
      // preview that does.
      "clear-done": async (args) => {
        const done = await doneCards((args as { list?: unknown }).list);
        for (const card of done) await binding.deleteRecord("cards", card.id);
        return { removed: done.length };
      },
      "list-done": async (args) => ({ cards: await doneCards((args as { list?: unknown }).list) }),
      "finish-card": (args) => ({ ok: true, card: String((args as { card?: unknown }).card ?? "") }),
    },
  });

  return createA2App(binding, {
    credentials: grants,
    modules: [{ name: "board", summary: "lists and the cards on them" }],
    operations: [
      { name: "archive-board", description: "Archive every card on the board.", destructive: true, module: "board", params: {} },
      {
        name: "count-cards",
        description: "Count the cards.",
        destructive: false,
        readOnly: true,
        idempotent: true,
        module: "board",
        params: {},
      },
      { name: "clear-done", description: "Delete every done card of a list.", destructive: true, preview: "list-done", module: "board", params: { list: { type: "ref", entity: "lists", required: true } } },
      { name: "list-done", description: "The done cards of a list.", destructive: false, readOnly: true, module: "board", params: { list: { type: "ref", entity: "lists", required: true } } },
      // Attached to an entity and gated on that record's state, so the record
      // level has both an available and a blocked operation to report.
      {
        name: "finish-card",
        description: "Mark one card done.",
        destructive: false,
        module: "board",
        entity: "cards",
        appliesWhen: { field: "done", ne: true },
        params: { card: { type: "ref", entity: "cards", required: true } },
      },
    ],
    // Two declared types, because class C drives two independent task
    // occurrences: one over HTTP through the full lifecycle, and one taken by
    // the CLI's listen primitive. An undeclared type is refused at `trigger`,
    // which is the app's own rule and worth exercising by obeying it.
    events: [{ type: "card.due_soon" }, { type: "card.handoff" }],
  });
}

/** Boot the reference app on an ephemeral port. */
export async function startReferenceApp(): Promise<ReferenceApp> {
  const app = buildReferenceApp();
  const server = createA2AppServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    app,
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    fullToken: FULL_TOKEN,
    readonlyToken: READONLY_TOKEN,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
