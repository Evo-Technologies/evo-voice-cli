import { Command } from "commander";

import { addGlobalFlags } from "../global-flags.js";
import {
  addPaginationOptions,
  changedKeys,
  collect,
  encoded,
  executeJsonWrite,
  executeRead,
  optionalList,
  paginationQuery,
  readObjectBody,
  requireAccountId,
  resolveCommandContext,
  withDefaultAccount,
  type PaginationOptions,
  type Query,
} from "./common.js";

// The Compliance Center: the records behind a 10DLC, verified calls (SHAKEN/STIR), caller
// ID name (CNAM) or toll-free texting application.
//
//   profile        the business identity (legal name, EIN, address, representative)
//   trust-product  what a profile is registered for: A2PMessaging, ShakenStir or Cnam
//   brand          the 10DLC brand on a profile's A2P trust product
//   campaign       what a brand's numbers text, and how people opt in
//   filing         the application itself: which of those it creates or reuses, and the numbers
//
// Each starts as a draft, which costs nothing and can be changed or deleted. `filing
// submit` is the one step that isn't taken back: it accepts the application's fees for
// the customer and files it with Twilio. What follows a submitted application (cancel,
// resubmit, withdraw a campaign, assign an imported registration) isn't here: use the
// dashboard, or `evov api`.

/** A list filter: the flag, and the query parameter it becomes. */
interface Filter {
  flag: string;
  query: string;
  description: string;
  /** One value rather than a repeatable list. */
  single?: boolean;
}

interface Resource {
  /** The subcommand: `evov compliance <name> ...`. */
  name: string;
  /** Its collection in the API: /compliance/<path>. */
  path: string;
  /** What it is, in words, for descriptions and write summaries. */
  label: string;
  description: string;
  filters: Filter[];
  /** A new draft's body. `account`: the body names the account, defaulting to the active one. */
  create?: { body: string; account: boolean };
  /** A draft's patch body. */
  patch?: string;
}

const CUSTOMER: Filter = { flag: "--customer-id <id>", query: "customerIds", description: "Filter by customer id" };
const PROFILE: Filter = { flag: "--profile-id <id>", query: "profileIds", description: "Filter by business profile id" };
const status = (values: string): Filter => ({ flag: "--status <status>", query: "statuses", description: `Filter by status: ${values}` });

const REVIEW_STATUSES = "Draft, PendingReview, InReview, Approved, Rejected, Deleted";

const RESOURCES: Resource[] = [
  {
    name: "profile",
    path: "profiles",
    label: "business profile",
    description: "Business profiles: the business identity a registration is filed under",
    filters: [CUSTOMER, status(REVIEW_STATUSES)],
    create: { body: "{customerId}", account: true },
    patch: "any of {business, address, representative, secondRepresentative, removeSecondRepresentative}; a section that is sent replaces the stored one",
  },
  {
    name: "trust-product",
    path: "trust-products",
    label: "trust product",
    description: "Trust products: what a business profile is registered for (A2P messaging, SHAKEN/STIR, CNAM)",
    filters: [
      CUSTOMER,
      PROFILE,
      { flag: "--kind <kind>", query: "kinds", description: "Filter by kind: A2PMessaging, ShakenStir, Cnam, Other" },
      status(REVIEW_STATUSES),
    ],
    create: { body: "{profileId, kind}", account: false },
    patch: "{a2PInformation} or, for a CNAM product, {cnamDisplayName}",
  },
  {
    name: "brand",
    path: "brands",
    label: "brand",
    description: "10DLC brands: a business registered with The Campaign Registry",
    filters: [CUSTOMER, PROFILE, status("Draft, Pending, InReview, Approved, Failed, Suspended, DeletionPending, DeletionFailed, Deleted")],
    create: { body: "{trustProductId, pathAnswers}", account: false },
    patch: "{pathAnswers}",
  },
  {
    name: "campaign",
    path: "campaigns",
    label: "campaign",
    description: "10DLC campaigns: what a brand's numbers text and how people opt in",
    filters: [
      CUSTOMER,
      { flag: "--brand-id <id>", query: "brandIds", description: "Filter by brand id" },
      status("Draft, Pending, InProgress, Verified, Failed, Suspended, Expired, Deleted"),
    ],
    create: { body: "{brandId, customerId}", account: false },
    patch: "{content}, which replaces the stored content",
  },
  {
    name: "filing",
    path: "filings",
    label: "application",
    description: "Applications (filings): what one registration creates or reuses, its numbers and its fees",
    filters: [
      CUSTOMER,
      status("Draft, Submitted, InProgress, ActionNeeded, Completed, Cancelled"),
      { flag: "--kind <kind>", query: "kind", description: "Filter by kind: TenDlc, ShakenStir, Cnam, TollFree", single: true },
      { flag: "--min-days-in-status <n>", query: "minDaysInStatus", description: "Only applications whose status hasn't changed for this many days", single: true },
    ],
    create: { body: "{customerId, kind}", account: true },
    patch: "any of {profileId, trustProductId, brandId, campaignId, phoneNumberIds, tollFreeContent}; an empty string clears an id",
  },
  {
    name: "toll-free-verification",
    path: "toll-free-verifications",
    label: "toll-free verification",
    description: "Toll-free verifications: one per toll-free number, made by a toll-free application",
    filters: [CUSTOMER, PROFILE, status(REVIEW_STATUSES)],
  },
];

/** `--profile-id <id>` is read from commander's options as `profileId`. */
function optionKey(flag: string): string {
  const name = flag.split(" ")[0]?.replace(/^--/, "") ?? "";
  return name.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
}

function addResource(root: Command, resource: Resource): Command {
  const { name, label } = resource;
  const base = `/compliance/${resource.path}`;
  const group = root.command(name).description(resource.description);

  const list = addGlobalFlags(group.command("list")).description(`List the active account's ${label}s (GET ${base})`);
  for (const filter of resource.filters) {
    if (filter.single) list.option(filter.flag, filter.description);
    else list.option(filter.flag, `${filter.description} (repeatable)`, collect, [] as string[]);
  }
  addPaginationOptions(list).action(async (options: PaginationOptions & Record<string, unknown>, command: Command) => {
    const context = resolveCommandContext(command);
    // Named always: a system administrator's list otherwise spans every account.
    const query: Query = { ...paginationQuery(options), accountIds: [requireAccountId(context)] };
    for (const filter of resource.filters) {
      const value = options[optionKey(filter.flag)];
      query[filter.query] = filter.single ? (value as string | undefined) : optionalList(value as string[] | undefined);
    }
    await executeRead(context, base, query, { emptyExit: true });
  });

  addGlobalFlags(group.command("get"))
    .argument("<id>", `The ${label}'s id`)
    .description(`Fetch one ${label} (GET ${base}/{id})`)
    .action(async (id: string, _options, command: Command) => {
      await executeRead(resolveCommandContext(command), `${base}/${encoded(id)}`);
    });

  const { create, patch } = resource;
  if (create) {
    addGlobalFlags(group.command("create").alias("new"))
      .description(
        `Start a draft ${label} (POST ${base}). Body via -f <file|->: ${create.body}` +
          (create.account ? "; the active account is the default accountId." : "."),
      )
      .requiredOption("-f, --file <path>", "JSON body file (use - for stdin)")
      .action(async (options: { file?: string }, command: Command) => {
        const context = resolveCommandContext(command);
        const given = readObjectBody(options.file);
        const body = create.account ? withDefaultAccount(given, context) : given;
        await executeJsonWrite(context, {
          method: "POST",
          path: base,
          body,
          summary: `Start a draft compliance ${label} on ${context.accountName} (${context.env.name}); fields: ${changedKeys(body)}`,
        });
      });
  }

  if (patch) {
    addGlobalFlags(group.command("patch"))
      .argument("<id>", `The ${label}'s id`)
      .description(`Change a draft ${label} (PATCH ${base}/{id}). Body via -f <file|->: ${patch}.`)
      .requiredOption("-f, --file <path>", "JSON body file (use - for stdin)")
      .action(async (id: string, options: { file?: string }, command: Command) => {
        const context = resolveCommandContext(command);
        const body = readObjectBody(options.file);
        await executeJsonWrite(context, {
          method: "PATCH",
          path: `${base}/${encoded(id)}`,
          body,
          summary: `Change draft compliance ${label} ${id} on ${context.accountName} (${context.env.name}); fields: ${changedKeys(body)}`,
        });
      });

    addGlobalFlags(group.command("delete"))
      .argument("<id>", `The ${label}'s id`)
      .description(`Delete a draft ${label} (DELETE ${base}/{id}); staging requires --force`)
      .action(async (id: string, _options, command: Command) => {
        const context = resolveCommandContext(command);
        await executeJsonWrite(context, {
          method: "DELETE",
          path: `${base}/${encoded(id)}`,
          summary: `delete draft compliance ${label} ${id} from ${context.accountName}`,
        }, { destructive: true });
      });
  }

  return group;
}

interface QuoteOptions {
  ein?: boolean;
  publicCompany?: boolean;
  dailySegments?: string;
  useCase?: string;
  reusesBrand?: boolean;
}

export function buildComplianceCommand(): Command {
  const root = new Command("compliance").description(
    "The Compliance Center: 10DLC, verified calls, caller ID name and toll-free texting registrations",
  );

  for (const resource of RESOURCES) {
    const group = addResource(root, resource);
    if (resource.name !== "filing") continue;
    addGlobalFlags(group.command("validate"))
      .argument("<id>", "The application's id")
      .description("Run every pre-submit check on an application and the drafts it creates, and price it (GET /compliance/filings/{id}/validate)")
      .action(async (id: string, _options, command: Command) => {
        await executeRead(resolveCommandContext(command), `/compliance/filings/${encoded(id)}/validate`);
      });

    addGlobalFlags(group.command("submit"))
      .argument("<id>", "The application's id")
      .description(
        "Accept the fees and submit a draft application (POST /compliance/filings/{id}/submit). It is filed with Twilio and its fees are charged, " +
          "and neither is taken back. Body via -f <file|->: {acceptFees: true, acceptedByName, priceTableVersion}, with the name of the person " +
          "accepting the fees and the price table version `filing validate` quotes. Staging requires --force.",
      )
      .requiredOption("-f, --file <path>", "JSON body file (use - for stdin)")
      .action(async (id: string, options: { file?: string }, command: Command) => {
        const context = resolveCommandContext(command);
        const body = readObjectBody(options.file);
        const by = typeof body.acceptedByName === "string" && body.acceptedByName.trim() ? body.acceptedByName.trim() : "(no name given)";
        await executeJsonWrite(context, {
          method: "POST",
          path: `/compliance/filings/${encoded(id)}/submit`,
          body,
          summary: `submit compliance application ${id} on ${context.accountName} (${context.env.name}): its fees are accepted by ${by} and it is filed with Twilio, which can't be undone`,
        }, { destructive: true });
      });
  }

  addGlobalFlags(root.command("prices"))
    .description("The current fee table, the risks a customer must see and the registration stages (GET /compliance/prices)")
    .action(async (_options, command: Command) => {
      await executeRead(resolveCommandContext(command), "/compliance/prices");
    });

  addGlobalFlags(root.command("quote"))
    .description("Pick the 10DLC path for a business and itemise its cost, before anything is filled in (GET /compliance/quote)")
    .option("--no-ein", "The business has no EIN or other tax ID")
    .option("--public-company", "The business is publicly traded")
    .option("--daily-segments <n>", "Expected message segments a day across all numbers")
    .option("--use-case <code>", "Campaign use case, to price its monthly fee (default: the path's usual one)")
    .option("--reuses-brand", "The brand already exists, so no brand fee applies")
    .action(async (options: QuoteOptions, command: Command) => {
      await executeRead(resolveCommandContext(command), "/compliance/quote", {
        hasEin: options.ein !== false,
        isPublicCompany: options.publicCompany,
        expectedDailySegments: options.dailySegments,
        useCase: options.useCase,
        reusesBrand: options.reusesBrand,
      });
    });

  return root;
}
