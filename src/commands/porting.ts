import { Command } from "commander";

import { CliError, EXIT } from "../exit-codes.js";
import { addGlobalFlags } from "../global-flags.js";
import {
  collect,
  encoded,
  executeJsonWrite,
  executeRead,
  readObjectBody,
  requireAccountId,
  resolveCommandContext,
} from "./common.js";
import { formatBytes, multipartBody } from "./file.js";

// Porting numbers in through Twilio, with the account's own Twilio account (Voice #362).
// Twilio keeps the record; Evo Voice only passes it on.
//
//   portability      whether numbers can be ported, before anything is filed
//   document upload  the losing carrier's bill, which a request needs
//   request create   files the port: Twilio emails the authorized representative a letter to sign
//   request get|list where a port stands
//
// US local and mobile numbers only. Cancelling a request isn't here: use `evov api`.

interface ListOptions {
  status?: string;
  createdAfter?: string;
  createdBefore?: string;
  pageSize?: string;
  pageToken?: string;
}

/** The numbers a request body names, for the summary. A PIN or an account number is never in it. */
function numbersIn(body: Record<string, unknown>): string {
  const list = Array.isArray(body.phoneNumbers) ? body.phoneNumbers : [];
  const numbers = list.map((n) => (n && typeof n === "object" ? (n as { phoneNumber?: unknown }).phoneNumber : n)).filter((n): n is string => typeof n === "string");
  if (numbers.length === 0) return "(no numbers)";
  return numbers.length > 10 ? `${numbers.slice(0, 10).join(", ")} and ${numbers.length - 10} more` : numbers.join(", ");
}

export function buildPortingCommand(): Command {
  const root = new Command("porting").description("Port numbers in through Twilio: portability, the carrier's bill, and port-in requests");

  addGlobalFlags(root.command("portability"))
    .description("Whether numbers can be ported in to the active account's Twilio account (GET /porting/portability). Files nothing")
    .requiredOption("--phone-number <e164>", "A number to check, such as +15551234567 (repeatable, up to 50)", collect, [] as string[])
    .action(async (options: { phoneNumber: string[] }, command: Command) => {
      const context = resolveCommandContext(command);
      if (options.phoneNumber.length === 0) throw new CliError(EXIT.USAGE, "Give at least one --phone-number");
      await executeRead(context, "/porting/portability", { accountId: requireAccountId(context), phoneNumbers: options.phoneNumber });
    });

  const document = root.command("document").description("The bills a port-in request is filed with");
  addGlobalFlags(document.command("upload"))
    .argument("<path>", "The bill: a PDF or an image, up to 10 MB")
    .description("Upload the losing carrier's bill (POST /porting/documents). Its id goes in a request's documentIds")
    .option("--name <name>", "The file's name (defaults to the local one)")
    .option("--content-type <type>", "MIME type (otherwise from the name)")
    .action(async (filePath: string, options: { name?: string; contentType?: string }, command: Command) => {
      const context = resolveCommandContext(command);
      const body = multipartBody(filePath, { accountId: requireAccountId(context) }, options.name, options.contentType);
      const size = Buffer.byteLength(body.file.dataBase64, "base64");
      await executeJsonWrite(context, {
        method: "POST",
        path: "/porting/documents",
        body,
        summary: `Upload ${body.file.fileName} (${formatBytes(size)}) to Twilio as a bill for a port in to ${context.accountName}`,
      }, {
        planBody: { multipart: true, fields: body.fields, file: { name: body.file.fileName, contentType: body.file.contentType, size } },
      });
    });

  const request = root.command("request").description("Port-in requests");
  addGlobalFlags(request.command("list"))
    .description("The active account's port-in requests (GET /porting/requests)")
    .option("--status <status>", "Only requests in this status, as Twilio names it (Canceled, In Progress, ...)")
    .option("--created-after <date>", "Created on or after, yyyy-MM-dd")
    .option("--created-before <date>", "Created on or before, yyyy-MM-dd")
    .option("--page-size <n>", "How many, up to 100 (default 50)")
    .option("--page-token <token>", "nextToken or previousToken from an earlier answer")
    .action(async (options: ListOptions, command: Command) => {
      const context = resolveCommandContext(command);
      await executeRead(context, "/porting/requests", {
        accountId: requireAccountId(context),
        status: options.status,
        createdAfter: options.createdAfter,
        createdBefore: options.createdBefore,
        pageSize: options.pageSize,
        pageToken: options.pageToken,
      });
    });

  addGlobalFlags(request.command("get"))
    .argument("<id>", "The request's id (KW...)")
    .description("One port-in request: its status, port date, and each number's status and rejection reason (GET /porting/requests/{id})")
    .action(async (id: string, _options, command: Command) => {
      const context = resolveCommandContext(command);
      await executeRead(context, `/porting/requests/${encoded(id)}`, { accountId: requireAccountId(context) });
    });

  addGlobalFlags(request.command("create").alias("new"))
    .description(
      "File a port-in request with Twilio (POST /porting/requests). Twilio emails the authorized representative a letter to sign within 30 days. " +
        "Body via -f <file|->: {phoneNumbers: [{phoneNumber, pin}], customerType, customerName, accountNumber, accountTelephoneNumber, address, " +
        "authorizedRepresentative, authorizedRepresentativeEmail, targetDate, documentIds}; the active account is the default accountId. " +
        "It is sent once and never resent by itself. Staging requires --force.",
    )
    .requiredOption("-f, --file <path>", "JSON body file (use - for stdin)")
    .action(async (options: { file?: string }, command: Command) => {
      const context = resolveCommandContext(command);
      const given = readObjectBody(options.file);
      const accountId = requireAccountId(context);
      // Never another tenant's: the numbers would land in its Twilio account.
      if (given.accountId !== undefined && given.accountId !== accountId) {
        throw new CliError(EXIT.USAGE, "The body names another account than the active one. Leave accountId out.");
      }
      const body = { ...given, accountId };
      await executeJsonWrite(context, {
        method: "POST",
        path: "/porting/requests",
        body,
        // A server error doesn't say whether Twilio took it: a second try could file the port twice.
        once: true,
        summary: `file a port-in request with Twilio for ${numbersIn(body)}, in to ${context.accountName} (${context.env.name})`,
      }, { destructive: true });
    });

  return root;
}
