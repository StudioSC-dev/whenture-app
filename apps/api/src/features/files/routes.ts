import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import {
  BookingFileForm as BookingFileFormSchema,
  BookingFileResponse as BookingFileResponseSchema,
  BookingFilesPath,
  BookingFileType,
  TripFilePath,
} from "@whenture/contracts";
import { idempotentWrite, requireIdempotencyKey, storedAnswer } from "../../idempotency.ts";
import { uuidv7 } from "../../middleware/request-id.ts";
import type { ApiEnv, AppDeps } from "../../types.ts";
import { bearerAuth } from "../prices/routes.ts";
import { IdempotencyHeaders, invalidRequest, problem, writeResponses } from "../trips/routes.ts";
import { addBookingFile, noSuchFile } from "../trips/service/index.ts";
import { checkUploadTarget, fileToOpen } from "./queries.ts";
import type { FileStorage } from "./storage.ts";
import { readUpload } from "./upload.ts";

/** Component names in the OpenAPI document; `.meta({})` copies first (see the prices routes). */
const BookingFileForm = BookingFileFormSchema.meta({}).openapi("BookingFileForm");
const BookingFileResponse = BookingFileResponseSchema.meta({}).openapi("BookingFileResponse");

export const uploadRoute = createRoute({
  method: "post",
  path: "/v1/trips/{tripId}/bookings/{bookingId}/files",
  summary: "Attach a PDF, JPEG or PNG to a booking",
  security: [{ [bearerAuth]: [] }],
  request: {
    params: BookingFilesPath,
    headers: IdempotencyHeaders,
    body: { required: true, content: { "multipart/form-data": { schema: BookingFileForm } } },
  },
  responses: {
    201: {
      description: "Stored; the file and the trip's new version",
      content: { "application/json": { schema: BookingFileResponse } },
    },
    ...writeResponses,
    400: problem(
      "Not one id and one PDF, JPEG or PNG of 1 to 10,485,760 bytes (`invalid_request`), or a missing or malformed Idempotency-Key (`idempotency_key_required`)",
    ),
    404: problem("No such trip or booking, or the caller is not a member (`not_found`)"),
    409: problem("The booking has 10 files, or the id is already used (`conflict`)"),
  },
});

const binary = { schema: { type: "string", format: "binary" } } as const;

/** What every download is sent with, so a browser saves the file and never runs it. */
const DOWNLOAD_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cache-Control": "private, no-store",
} as const;

export const downloadRoute = createRoute({
  method: "get",
  path: "/v1/trips/{tripId}/files/{fileId}",
  summary: "The bytes of a file on one of the trip's bookings",
  security: [{ [bearerAuth]: [] }],
  request: { params: TripFilePath },
  responses: {
    200: {
      description: "The file as it was sent. No ETag, and never a 304",
      headers: z.object({
        "Content-Length": z.string().openapi({ description: "The file's size in bytes" }),
        "Content-Disposition": z.string().openapi({
          description: "`attachment`, with the name in ASCII and, in `filename*`, in UTF-8",
        }),
        ...Object.fromEntries(
          Object.entries(DOWNLOAD_HEADERS).map(([name, value]) => [
            name,
            z.string().openapi({ description: `Always \`${value}\`` }),
          ]),
        ),
      }),
      content: Object.fromEntries(BookingFileType.options.map((type) => [type, binary])),
    },
    400: problem("Invalid parameters (`invalid_request`)"),
    401: problem("No valid bearer token (`unauthenticated`)"),
    403: problem("The token is valid but belongs to no user (`unknown_user`)"),
    404: problem("No such trip or file, or the caller is not a member (`not_found`)"),
  },
});

/** `attachment` with the name twice: in ASCII for old clients, and as it is (RFC 6266). */
function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["%\\]/gu, "_");
  const utf8 = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`;
}

/**
 * The two file routes. The bytes go through the API, so nobody gets a link to the storage
 * (docs/adr/0005-booking-files.md). Mounted only when the API has a file store, and before the
 * ETag middleware: a download must never answer 304.
 */
export function filesRouter(deps: AppDeps, files: FileStorage): OpenAPIHono<ApiEnv> {
  const router = new OpenAPIHono<ApiEnv>({
    defaultHook: (result) => {
      if (!result.success) throw invalidRequest(result.error.issues);
    },
  });

  // Not `router.openapi`: its form check trusts the sender about the size and drops repeated fields.
  router.openAPIRegistry.registerPath(uploadRoute);
  router.post(uploadRoute.getRoutingPath(), requireIdempotencyKey(), async (c) => {
    const path = BookingFilesPath.safeParse(c.req.param());
    if (!path.success) throw invalidRequest(path.error.issues);
    const { bytes, ...file } = await readUpload(c.req.raw);
    const userId = c.get("userId");
    const tripId = await checkUploadTarget(deps.db, userId, path.data);
    const request = { id: file.id, name: file.name, sha256: file.sha256 };
    const stored = await storedAnswer(deps.db, c, request);
    if (stored !== undefined) return stored;

    const key = `booking-files/${tripId}/${uuidv7(deps.now().getTime())}`;
    let applied = false;
    try {
      await files.put(key, bytes, file.type);
      return await idempotentWrite(
        deps.db,
        c,
        request,
        async (tx) => ({
          status: 201,
          body: await addBookingFile(tx, { userId, origin: "api" }, path.data, {
            ...file,
            key,
            sizeBytes: bytes.byteLength,
          }),
        }),
        () => {
          applied = true;
        },
      );
    } finally {
      // A replay, or a failure before the commit: nothing points to this object. Once the commit
      // was sent the row may exist whatever came back, so the object stays.
      if (!applied) files.discard({ id: file.id, key });
    }
  });

  router.openapi(downloadRoute, async (c) => {
    const file = await fileToOpen(deps.db, c.get("userId"), c.req.valid("param"));
    if (file === undefined) throw noSuchFile();
    const bytes = await files.get(file.key);
    if (bytes === null) {
      deps.log.error({ fileId: file.id }, "a file's object is missing");
      throw noSuchFile();
    }
    return new Response(new Uint8Array(bytes), {
      headers: {
        ...DOWNLOAD_HEADERS,
        "Content-Type": file.contentType,
        "Content-Length": String(bytes.byteLength),
        "Content-Disposition": contentDisposition(file.name),
      },
    }) as never;
  });
  return router;
}
