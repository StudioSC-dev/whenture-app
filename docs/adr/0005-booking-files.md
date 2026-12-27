# 0005: Files of a booking go through the API

Date: 2026-12-19. Status: accepted.

## Problem

A traveler keeps the confirmation with the booking: a PDF, a photo or a screenshot. The bytes belong in private object storage and the row in Postgres. The two can't change in one transaction, and somebody has to decide who may read an object.

## Decision

**Bytes go through the API, both ways.** An upload is one request, which the API reads to at most 10 MiB plus 64 KiB of form, checks and stores. A download is one request, which the API answers with the bytes. Every read goes through the same check of sign-in, trip and role, and nobody ever holds a link to the storage.

**One bounded call inside the request.** The rule is to queue a job for anything slow. A traveler waits for the file, so it can't be queued. An upload makes one storage call and a download makes one, each with a limit of 20 seconds, and a failed or late one is a 500. Besides the sign-in ([0004](0004-server-side-sign-in.md)), this is the only exception. Every other request uses only our own database. A body that arrives slowly, or the unread rest of one that is too big, has no limit of its own: Node's request timeout and the listener's own drain limit bound it, and only the two signed-in travelers can send one.

**The first bytes decide the type.** PDF, JPEG and PNG. The type and the extension a file was sent with are ignored. A download is always an attachment, with `nosniff` and a policy that runs nothing, so a file can't act as a page of the app.

**One condition says what a booking's file is.** `bookingFiles` in `packages/db/src/queries/trip.ts` is used to list, count, download and remove. It also checks that the storage key is under the trip's own folder, so a wrong row can never open or delete another trip's object.

**The object first, then the row.** The key is new for every attempt, so an object is never overwritten. A row points to an object that was already stored.

**Deletes are tried once.** The API deletes an object after the answer is ready, when a commit removed its row, or when an upload certainly wrote nothing. If the commit was sent and no result came back, the row may exist, so the object stays.

## The gap we accept

An object can stay behind with no live row:

- a delete failed or passed its limit (the log has the file's id, never its key);
- the process stopped between the commit and the delete;
- a commit had no result and had in fact not happened;
- the store finished an upload after its limit, when the delete had already run.

Such an object is private, and nothing points to it. It costs a little storage. There is no timer and no second try.

To find them by hand:

1. Stop uploads: restart the API with `FILES_STORE` unset.
2. List the keys under `booking-files/` that are older than a day.
3. Take out every `r2_key` of a live row of `app.document` in the **live** database. A copy or an older restore lacks the newest rows, and would name files that are in use.
4. What is left are the candidates. Delete them, then turn files on again.

## Rejected

- **Signed links:** whoever holds a link can open the file until it expires, after leaving the trip too. An upload by link needs a second step to check the size and the type, and leaves an object behind when that step never comes.
- **A job for the upload:** the bytes would have to wait somewhere, which is the same problem again.
- **The bytes in Postgres:** the database and every nightly dump would grow with photos.
- **A clean-up timer:** it would keep the database awake, and a mistake in it deletes files people need. Objects left behind are rare for two travelers.
- **Deleting after an unknown commit:** it could delete the object of a row that exists.

## Costs

- An upload holds the file in memory while it is checked and stored, and a download while it is sent.
- Database backups don't hold the files (`docs/deploy/backup-restore.md`).
