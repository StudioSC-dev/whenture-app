import { z } from "zod";
import {
  CurrencyCode,
  IanaZone,
  IsoDate,
  LocalTime,
  Money,
  NonNegativeMinorUnits,
  OriginCode,
  openList,
  Text,
  Title,
  UuidV7,
} from "./common.ts";

/*
 * Bookings: the record of a reservation made elsewhere, such as a flight, hotel or restaurant.
 * Whenture never books or pays. Every departure and arrival is kept as printed: local date, time
 * and zone at each end. The same compatibility rules as the trip contract.
 */

export const BookingType = z.enum(["flight", "hotel", "train", "restaurant", "activity", "other"]);
export type BookingType = z.infer<typeof BookingType>;
export const BookingStatus = z.enum(["pending_confirm", "confirmed", "cancelled"]);
export type BookingStatus = z.infer<typeof BookingStatus>;

/** Text a booking can store: Postgres keeps no NUL, in a text column or in JSONB. */
const storable = (text: z.ZodString) =>
  text.refine((value) => !value.includes("\u0000"), "must not hold a NUL character");

const Name = storable(Title);
const Note = storable(Text);
const Provider = storable(z.string().trim().min(1).max(120));
const ConfirmationCode = storable(z.string().trim().min(1).max(64));
const PartNumber = storable(z.string().trim().min(1).max(20)).describe(
  "Flight or train number, for example ZZ 428",
);
const Terminal = storable(z.string().trim().min(1).max(40));
const Address = storable(z.string().trim().min(1).max(500));

/** The total for everyone, never multiplied by people. */
const BookingPrice = z.object({ amountMinor: NonNegativeMinorUnits, currency: CurrencyCode });

/** One end of a part as printed. Null or left out means "not known". */
const BookingEndInput = z.object({
  date: IsoDate,
  time: LocalTime.nullable().optional(),
  tz: IanaZone,
  name: Name.nullable().optional(),
  airport: OriginCode.nullable().optional(),
  terminal: Terminal.nullable().optional(),
  address: Address.nullable().optional(),
});
export type BookingEndInput = z.infer<typeof BookingEndInput>;

/** One flight, train ride, stay or visit. Which fields it needs depends on the booking's type. */
export const BookingPartInput = z.object({
  number: PartNumber.nullable().optional(),
  start: BookingEndInput,
  end: BookingEndInput.nullable().optional(),
});
export type BookingPartInput = z.infer<typeof BookingPartInput>;

const PartsInput = z.array(BookingPartInput).min(1).max(12);
/** The planned stops the booking covers. An id sent twice counts once. */
const StopIdsInput = z.array(z.uuid()).max(20);

export const BookingAddChange = z.object({
  type: z.literal("booking.add"),
  id: UuidV7,
  bookingType: BookingType,
  title: Name,
  parts: PartsInput,
  status: BookingStatus.exclude(["cancelled"]).optional(),
  paid: z.boolean().optional(),
  stopIds: StopIdsInput.optional(),
  provider: Provider.nullable().optional(),
  confirmationCode: ConfirmationCode.nullable().optional(),
  note: Note.nullable().optional(),
  price: BookingPrice.nullable().optional(),
});
export type BookingAddChange = z.infer<typeof BookingAddChange>;

/**
 * Changes only the fields it holds. Null clears the provider, the code, the note or the price;
 * `parts` and `stopIds` replace the whole list. A booking's type never changes.
 */
export const BookingUpdateChange = z.object({
  type: z.literal("booking.update"),
  bookingId: z.uuid(),
  title: Name.optional(),
  parts: PartsInput.optional(),
  status: BookingStatus.optional(),
  paid: z.boolean().optional(),
  stopIds: StopIdsInput.optional(),
  provider: Provider.nullable().optional(),
  confirmationCode: ConfirmationCode.nullable().optional(),
  note: Note.nullable().optional(),
  price: BookingPrice.nullable().optional(),
});
export type BookingUpdateChange = z.infer<typeof BookingUpdateChange>;

export const BookingRemoveChange = z.object({
  type: z.literal("booking.remove"),
  bookingId: z.uuid(),
});
export type BookingRemoveChange = z.infer<typeof BookingRemoveChange>;

/** The file types a booking can hold, decided by a file's first bytes. */
export const BookingFileType = z.enum(["application/pdf", "image/jpeg", "image/png"]);
export type BookingFileType = z.infer<typeof BookingFileType>;

/** The most bytes a file can have. */
export const MAX_FILE_BYTES = 10_485_760;
/** The most live files a booking can have. */
export const MAX_BOOKING_FILES = 10;

/** A file on a booking, in a response. Its id names it to download and to remove. */
export const BookingFile = z
  .object({
    id: z.uuid(),
    name: z.string(),
    contentType: openList(BookingFileType.options),
    sizeBytes: z.number().int(),
    addedAt: z.iso.datetime({ offset: true }),
  })
  .meta({ id: "BookingFile" });
export type BookingFile = z.infer<typeof BookingFile>;

/** `POST /v1/trips/{tripId}/bookings/{bookingId}/files`, path. */
export const BookingFilesPath = z.object({ tripId: z.uuid(), bookingId: z.uuid() });
export type BookingFilesPath = z.infer<typeof BookingFilesPath>;

/** `GET /v1/trips/{tripId}/files/{fileId}`, path. */
export const TripFilePath = z.object({ tripId: z.uuid(), fileId: z.uuid() });
export type TripFilePath = z.infer<typeof TripFilePath>;

/** The upload's multipart form: exactly one of each. The file's sent type decides nothing. */
export const BookingFileForm = z.object({
  id: UuidV7,
  file: z.instanceof(File).meta({
    type: "string",
    format: "binary",
    description: "A PDF, JPEG or PNG of 1 to 10,485,760 bytes",
  }),
});
export type BookingFileForm = z.infer<typeof BookingFileForm>;

/** The answer to an upload. */
export const BookingFileResponse = z.object({
  tripId: z.uuid(),
  tripVersion: z.number().int(),
  file: BookingFile,
});
export type BookingFileResponse = z.infer<typeof BookingFileResponse>;

/** Removes one file from its booking. */
export const FileRemoveChange = z.object({ type: z.literal("file.remove"), fileId: z.uuid() });
export type FileRemoveChange = z.infer<typeof FileRemoveChange>;

/** The `details_version` that `BookingDetails` describes. */
export const BOOKING_DETAILS_VERSION = 1;

const StoredEnd = z.object({
  date: IsoDate,
  time: LocalTime.nullable(),
  tz: IanaZone,
  name: Name.nullable(),
  airport: OriginCode.nullable(),
  terminal: Terminal.nullable(),
  address: Address.nullable(),
});

/**
 * `booking.details`, version 1, checked on every write and every read. The same limits as the
 * request, with every field present: a value that is not known is null.
 */
export const BookingDetails = z.object({
  title: Name,
  parts: z
    .array(z.object({ number: PartNumber.nullable(), start: StoredEnd, end: StoredEnd.nullable() }))
    .min(1)
    .max(12),
  paid: z.boolean(),
  note: Note.nullable(),
  price: BookingPrice.nullable(),
});
export type BookingDetails = z.infer<typeof BookingDetails>;
export type BookingPart = BookingDetails["parts"][number];

const TripBookingEnd = z.object({
  date: IsoDate,
  time: LocalTime.nullable(),
  tz: z.string(),
  name: z.string().nullable(),
  airport: z.string().nullable(),
  terminal: z.string().nullable(),
  address: z.string().nullable(),
});

/**
 * A booking in a response. `stopIds` holds the live stops it covers, sorted; `files` its files,
 * oldest first, then by id.
 */
export const TripBooking = z.object({
  id: z.uuid(),
  bookingType: openList(BookingType.options),
  status: openList(BookingStatus.options),
  title: z.string(),
  provider: z.string().nullable(),
  confirmationCode: z.string().nullable(),
  note: z.string().nullable(),
  parts: z.array(
    z.object({
      number: z.string().nullable(),
      start: TripBookingEnd,
      end: TripBookingEnd.nullable(),
    }),
  ),
  paid: z.boolean(),
  price: Money.nullable(),
  stopIds: z.array(z.uuid()),
  files: z.array(BookingFile),
});
export type TripBooking = z.infer<typeof TripBooking>;

/**
 * `GET /v1/trips/{tripId}/bookings`: every booking that was not removed, cancelled ones included,
 * by the first part's printed date, then its time (no time first), then id.
 */
export const BookingsResponse = z.object({ tripId: z.uuid(), bookings: z.array(TripBooking) });
export type BookingsResponse = z.infer<typeof BookingsResponse>;
