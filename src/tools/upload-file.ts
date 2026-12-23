// Copyright (c) Microsoft Corporation.
// Licensed under the MIT license.

/**
 * Tool: content_file_upload
 *
 * Upload content to a container. Small content goes via simple PUT.
 *
 * Argument validation is declared once as a Zod schema (see `defineTool` and the
 * shared builders in `../tooling/fields.ts`). Note `content` is a plain
 * `z.string()` — an EMPTY string is a valid (empty) file, so only presence and
 * string type are enforced, not non-emptiness. `folderPath` is optional and
 * normalized (defaults to the container root).
 */

import { getContainerDrive, uploadSmallFile, getFileMetadata, listFilePage, downloadFile, replaceFile, deleteFile } from "../graph-client.js";
import { defineTool } from "../tooling/define-tool.js";
import { nonEmptyString, folderPath, z } from "../tooling/fields.js";
import { requireContentAccess, fileBytes, fileId, assertFileAccess } from "./content-access.js";
import { ok } from "../responses.js";
import { withConfirmation } from "./confirmation.js";
import { ValidationError } from "../errors.js";

const stableId = (name: string) => nonEmptyString(name).refine((value) => {
  try { fileId(value); return true; } catch { return false; }
}, "Invalid stable identifier.");
const encoding = z.enum(["utf8", "base64"]).default("utf8");

const schema = z.object({
  containerId: stableId("containerId"),
  fileName: nonEmptyString("fileName", "Target file name (e.g., 'report.txt').")
    .refine((name) => !/[/\\:#?*\u0000-\u001f]/.test(name) && name !== "." && name !== "..", "Invalid file name."),
  // Empty content is a valid empty file: enforce string type + presence only.
  content: z
    .string({ required_error: "content is required", invalid_type_error: "content must be a string" })
    .describe("The text content to upload."),
  encoding,
  folderPath: folderPath("folderPath", {
    description: "Optional folder path (e.g., 'Documents/Reports'). Defaults to root.",
  }),
});

export const uploadFileTool = defineTool({
  name: "content_file_upload",
  annotations: { plane: "content", requiresConsent: true },
  description:
    "Upload UTF-8 text or base64 binary content, at most 4 MiB decoded, to a container file. " +
    "An existing file at the path is overwritten; use content_file_replace for conditional stable-ID updates.",
  schema,
  handler: async (args) => {
    const gate = requireContentAccess();
    if (gate) return gate;

    const { containerId, fileName, content } = args;
    // `folderPath` arrives normalized (no leading/trailing or empty segments), or
    // undefined/empty for the container root.
    const normalizedFolder = args.folderPath;
    if (normalizedFolder?.split("/").some((part) => part === "." || part === ".." || /[\\:#?*\u0000-\u001f]/.test(part))) {
      throw new ValidationError("Invalid folder path.");
    }
    const bytes = fileBytes(content, args.encoding);

    const drive = await getContainerDrive(containerId, assertFileAccess);
    const revoked = requireContentAccess();
    if (revoked) return revoked;
    const targetPath = normalizedFolder ? `/${normalizedFolder}/${fileName}` : `/${fileName}`;
    const item = await uploadSmallFile(drive.id, targetPath, args.encoding === "utf8" ? content : bytes);

    let output = `## File Uploaded\n\n`;
    output += `| Property | Value |\n|----------|-------|\n`;
    output += `| **File** | ${item.name} |\n`;
    output += `| **Size** | ${item.size ?? 0} bytes |\n`;
    output += `| **Path** | ${targetPath} |\n`;
    output += `| **Item ID** | \`${item.id}\` |\n`;
    if (item.webUrl) output += `| **URL** | ${item.webUrl} |\n`;

    return ok(
      { name: item.name, id: item.id, size: item.size ?? 0, path: targetPath, webUrl: item.webUrl },
      output,
    );
  },
});

const identified = { driveId: stableId("driveId"), itemId: stableId("itemId") };
const readAnnotations = { plane: "content" as const, requiresConsent: true, readOnly: true };

export const fileMetadataTool = defineTool({
  name: "content_file_metadata_get",
  description: "Get metadata only by stable driveId and itemId, including eTag; does not download content.",
  annotations: readAnnotations,
  schema: z.object(identified),
  handler: async ({ driveId, itemId }) => {
    const gate = requireContentAccess(); if (gate) return gate;
    return ok(await getFileMetadata(driveId, itemId), "File metadata");
  },
});

export const fileDownloadTool = defineTool({
  name: "content_file_download",
  description: "Download one file by stable ID as byte-faithful base64. Maximum 4 MiB; larger files fail without truncation.",
  annotations: readAnnotations,
  schema: z.object(identified),
  handler: async ({ driveId, itemId }) => {
    const gate = requireContentAccess(); if (gate) return gate;
    const bytes = await downloadFile(driveId, itemId);
    return ok({ driveId, itemId, encoding: "base64", content: bytes.toString("base64"), size: bytes.length }, "File downloaded");
  },
});

export const fileListTool = defineTool({
  name: "content_file_list",
  description: "List one page of root or one folder children with stable IDs and metadata. Pass returned nextLink unchanged with the same driveId/folderId.",
  annotations: readAnnotations,
  schema: z.object({ driveId: stableId("driveId"), folderId: stableId("folderId").optional(), nextLink: nonEmptyString("nextLink").optional() }),
  handler: async ({ driveId, folderId, nextLink }) => {
    const gate = requireContentAccess(); if (gate) return gate;
    const page = await listFilePage(driveId, folderId, nextLink);
    return ok({ items: page.value, nextLink: page["@odata.nextLink"] }, page.value.length ? "Folder contents" : "Folder is empty");
  },
});

export const fileReplaceTool = defineTool({
  name: "content_file_replace",
  description: "Replace an existing file by stable ID with UTF-8 or base64 content (4 MiB decoded maximum). Requires current non-wildcard eTag; stale tags report CONFLICT. Never creates a file.",
  annotations: { plane: "content", requiresConsent: true },
  schema: z.object({ ...identified, content: z.string(), encoding, eTag: nonEmptyString("eTag").refine((tag) => tag !== "*" && !/[\r\n]/.test(tag), "A non-wildcard eTag is required.") }),
  handler: async ({ driveId, itemId, content, encoding, eTag }) => {
    const gate = requireContentAccess(); if (gate) return gate;
    return ok(await replaceFile(driveId, itemId, fileBytes(content, encoding), eTag), "File replaced");
  },
});

export const fileDeleteTool = withConfirmation(defineTool({
  name: "content_file_delete",
  description: "Delete one file by stable ID with confirm=true. No folder recursion or permanent purge.",
  annotations: { plane: "content", requiresConsent: true, destructive: true },
  schema: z.object({ ...identified, confirm: z.boolean().optional() }),
  handler: async ({ driveId, itemId }) => {
    const gate = requireContentAccess(); if (gate) return gate;
    await deleteFile(driveId, itemId);
    return ok({ driveId, itemId }, "File deleted");
  },
}));

